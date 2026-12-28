// server.js: the Twilio side of Duka Voice.
//
// Flow of one call:
//   1. A call comes in, so Twilio asks POST /twiml what to do.
//   2. We reply "use Conversation Relay with this WebSocket, greeting and voice".
//   3. Twilio opens the WebSocket /ws for the whole call. It turns the caller's
//      speech into text and sends it to us; we send text back and Twilio speaks it.
//   4. agent.js decides what to say (Claude plus the shop tools in shop.js).
//
// Based on Twilio's Anthropic Conversation Relay starter kit (MIT).

import Fastify from "fastify";
import fastifyWs from "@fastify/websocket";
import fastifyFormBody from "@fastify/formbody";
import Anthropic from "@anthropic-ai/sdk";
import dotenv from "dotenv";
import { runTurn, trimAfterInterrupt } from "./agent.js";
import { registerBrowserTest } from "./browser-test.js";
dotenv.config();

const PORT = process.env.PORT || 8080;
const DOMAIN = process.env.NGROK_URL; // our public address, e.g. voice.halisisoftworks.co.ke
const WS_URL = `wss://${DOMAIN}/ws`;

// Spoken by Twilio the instant the call connects, before Claude is involved.
const WELCOME_GREETING = "Habari! Karibu Mama Wanjiku's Duka. Ungependa nini leo?";
// ElevenLabs voice. The "-v3" model can speak Swahili.
const VOICE = process.env.ELEVENLABS_VOICE || "UgBBYS2sOqTuMpoF3BR0-v3";

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

// One memory per live call, keyed by Twilio's Call SID: { conversation, order, queue }.
const sessions = new Map();

const fastify = Fastify();
fastify.register(fastifyFormBody);
fastify.register(fastifyWs);

// 1) Twilio asks what to do with the call. We answer with TwiML (XML instructions).
fastify.all("/twiml", async (request, reply) => {
  reply.type("text/xml").send(
    `<?xml version="1.0" encoding="UTF-8"?><Response><Connect>` +
    `<ConversationRelay url="${WS_URL}" welcomeGreeting="${WELCOME_GREETING}" ttsProvider="ElevenLabs" voice="${VOICE}" />` +
    `</Connect></Response>`
  );
});

// 2) The live WebSocket for the call.
fastify.register(async function (fastify) {
  fastify.get("/ws", { websocket: true }, (ws) => {
    // Sends words to Twilio to be spoken. last=true means "this reply is complete".
    const speak = (token, last) => ws.send(JSON.stringify({ type: "text", token, last }));

    ws.on("message", (data) => {
      const message = JSON.parse(data);

      switch (message.type) {
        case "setup": // the call connected: start an empty memory
          ws.callSid = message.callSid;
          console.log("Setup for call:", ws.callSid);
          sessions.set(ws.callSid, { conversation: [], order: [], queue: Promise.resolve() });
          break;

        case "prompt": { // the caller finished speaking; voicePrompt is the transcript
          const session = sessions.get(ws.callSid);
          console.log("Caller said:", message.voicePrompt);
          // Handle turns one at a time, in order, even if the caller speaks again mid-reply.
          session.queue = session.queue.then(async () => {
            session.conversation.push({ role: "user", content: message.voicePrompt });
            try {
              await runTurn(anthropic, session, speak);
            } catch (err) {
              console.error("Turn failed:", err.message);
              speak("Samahani, kuna shida kidogo. Tafadhali rudia.", true); // "Sorry, a small problem. Please repeat."
            }
          });
          break;
        }

        case "interrupt": // the caller talked over the agent
          console.log("Interrupted after:", message.utteranceUntilInterrupt);
          trimAfterInterrupt(sessions.get(ws.callSid), message.utteranceUntilInterrupt);
          break;

        default:
          console.warn("Unknown message type:", message.type);
      }
    });

    ws.on("close", () => {
      console.log("Call ended:", ws.callSid);
      sessions.delete(ws.callSid);
    });
  });
});

// 3) Browser test phone (/phone), cheaper than real calls for testing.
registerBrowserTest(fastify);

// Listen on all interfaces so Caddy (in Docker) can reach us. ufw keeps 8080 closed to the internet.
fastify.listen({ port: PORT, host: "0.0.0.0" }).then(() => {
  console.log(`Server running at http://localhost:${PORT} and ${WS_URL}`);
}).catch((err) => {
  console.error(err);
  process.exit(1);
});
