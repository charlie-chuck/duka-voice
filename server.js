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
import { runTurn, stopTurn, trimAfterInterrupt } from "./agent.js";
import { registerBrowserTest } from "./browser-test.js";
import { registerSwahiliEars } from "./swahili-ears.js";
dotenv.config();

const PORT = process.env.PORT || 8080;
const DOMAIN = process.env.NGROK_URL; // our public address, e.g. voice.halisisoftworks.co.ke
const WS_URL = `wss://${DOMAIN}/ws`;

// Spoken by Twilio the instant the call connects, before Claude is involved.
const WELCOME_GREETING = "Habari! Karibu Mama Wanjiku's Duka. Ungependa nini leo?";
// ElevenLabs voice. The "-v3" model can speak Swahili.
const VOICE = process.env.ELEVENLABS_VOICE || "UgBBYS2sOqTuMpoF3BR0-v3";

// How Twilio decides you have finished talking.
//   "flux"  = Deepgram Flux: one model listens and detects the end of your turn (newer, more natural)
//   "nova"  = the old default (nova-3 plus a silence timer)
// Switch in .env with LISTEN=nova, then pm2 restart, if flux misbehaves.
const LISTEN = process.env.LISTEN || "flux";
// STT_LANG (optional, in .env) = language Twilio listens in, e.g. STT_LANG=sw to test Swahili listening.
const STT_LANG = process.env.STT_LANG || "";
const LISTEN_ATTRS = (LISTEN === "flux" ? ` transcriptionProvider="Deepgram" speechModel="flux"` : ` transcriptionProvider="Deepgram"`) +
  (STT_LANG ? ` transcriptionLanguage="${STT_LANG}"` : "");

// Our own Swahili listener (swahili-ears.js) is on when an ElevenLabs key is in .env.
// SWAHILI_EARS=off in .env switches back to Twilio's English listener.
const SWAHILI_EARS = !!process.env.ELEVENLABS_API_KEY && process.env.SWAHILI_EARS !== "off";

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

// One memory per live call, keyed by Twilio's Call SID: { conversation, order, queue }.
const sessions = new Map();

const fastify = Fastify();
fastify.register(fastifyFormBody);
fastify.register(fastifyWs);

// 1) Twilio asks what to do with the call. We answer with TwiML (XML instructions).
fastify.all("/twiml", async (request, reply) => {
  reply.type("text/xml").send(
    `<?xml version="1.0" encoding="UTF-8"?><Response>` +
    // Send a copy of the caller's audio to our Swahili listener (only when it is on).
    (SWAHILI_EARS ? `<Start><Stream url="wss://${DOMAIN}/audio" track="inbound_track" /></Start>` : "") +
    `<Connect>` +
    `<ConversationRelay url="${WS_URL}" welcomeGreeting="${WELCOME_GREETING}" ttsProvider="ElevenLabs" voice="${VOICE}"${LISTEN_ATTRS} events="speaker-events" hints="ndio,hapana,sawa,nataka,unga,sukari,mchele,maziwa,mkate,mafuta,chai,sabuni,moja,mbili,tatu,nne,tano,asante,karibu" />` +
    `</Connect></Response>`
  );
});

// The caller finished a sentence (from Twilio's listener or from our Swahili listener).
// A sentence that ends in "..." is unfinished (the caller paused mid-sentence).
// We hold it this long for the rest before answering.
const UNFINISHED_WAIT_MS = Number(process.env.UNFINISHED_WAIT_MS || 2500);

function callerSaid(session, text) {
  if (!session) return console.warn("No live call for this sentence:", text);
  console.log(new Date().toISOString().slice(11, 19), "Caller said:", text);
  clearTimeout(session.resumeTimer); // a new sentence arrived, so no need to resume the old reply
  clearTimeout(session.unfinishedTimer);
  if (session.unfinished) { text = session.unfinished + " " + text; session.unfinished = ""; }
  if (/(\.\.\.|…)\s*$/.test(text)) {
    session.unfinished = text.replace(/(\.\.\.|…)\s*$/, "");
    session.unfinishedTimer = setTimeout(() => {
      const held = session.unfinished; session.unfinished = "";
      if (held) callerSaid(session, held);
    }, UNFINISHED_WAIT_MS);
    return; // wait for the rest of the sentence
  }
  // If Claude is still writing a reply, the caller has more to say:
  // stop that reply and answer everything together.
  stopTurn(session, "");
  // Handle turns one at a time, in order.
  session.queue = session.queue.then(async () => {
    session.conversation.push({ role: "user", content: text });
    session.t0 = Date.now(); // for timing logs: how long until the caller hears us
    try {
      await runTurn(anthropic, session, session.speak);
    } catch (err) {
      console.error("Turn failed:", err.message);
      session.speak("Samahani, kuna shida kidogo. Tafadhali rudia.", true); // "Sorry, a small problem. Please repeat."
    }
  });
}

// After an interruption that stopped a reply, wait this long for a new sentence, then reply anyway.
const RESUME_AFTER_MS = Number(process.env.RESUME_AFTER_MS || 1800);

function resumeReply(session) {
  session.queue = session.queue.then(async () => {
    const conv = session.conversation;
    // Drop the half reply that was cut off, so Claude answers the caller's sentence fresh.
    if (conv.length && conv[conv.length - 1].role === "assistant" && typeof conv[conv.length - 1].content === "string") conv.pop();
    if (!conv.length || conv[conv.length - 1].role !== "user") return; // nothing waiting for an answer
    console.log(new Date().toISOString().slice(11, 19), "No new sentence after the interruption: answering again");
    session.t0 = Date.now();
    try {
      await runTurn(anthropic, session, session.speak);
    } catch (err) {
      console.error("Turn failed:", err.message);
      session.speak("Samahani, kuna shida kidogo. Tafadhali rudia.", true);
    }
  });
}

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
          console.log("Setup for call:", ws.callSid, "listening with", SWAHILI_EARS ? "our Swahili ears (ElevenLabs)" : LISTEN + " " + (STT_LANG || "default language"));
          sessions.set(ws.callSid, { conversation: [], order: [], queue: Promise.resolve(), speak });
          break;

        case "prompt": // Twilio's own (English) listener heard something
          if (SWAHILI_EARS) { // we listen in Swahili ourselves, so this is only logged
            console.log(new Date().toISOString().slice(11, 19), "(Twilio English heard:", message.voicePrompt + ")");
            break;
          }
          callerSaid(sessions.get(ws.callSid), message.voicePrompt);
          break;

        case "interrupt": { // the caller talked over the agent
          const session = sessions.get(ws.callSid);
          if (!session) break;
          console.log(new Date().toISOString().slice(11, 19), "Interrupted after:", message.utteranceUntilInterrupt);
          // Reply still being written? Stop it. Already written? Cut the saved copy.
          if (stopTurn(session, message.utteranceUntilInterrupt)) {
            // A noise or "eeh" can stop a reply that was never heard. If no new sentence
            // comes soon, answer the caller's last sentence again so the call never goes quiet.
            clearTimeout(session.resumeTimer);
            session.resumeTimer = setTimeout(() => resumeReply(session), RESUME_AFTER_MS);
          } else {
            trimAfterInterrupt(session, message.utteranceUntilInterrupt);
          }
          break;
        }

        case "info":  // speaker events: when Twilio thinks the agent / caller starts and stops talking
        case "error":
        default:
          console.log(new Date().toISOString().slice(11, 19), "TWILIO", message.type, JSON.stringify(message).slice(0, 300));
      }
    });

    ws.on("close", () => {
      console.log("Call ended:", ws.callSid);
      clearTimeout(sessions.get(ws.callSid)?.resumeTimer);
      clearTimeout(sessions.get(ws.callSid)?.unfinishedTimer);
      sessions.delete(ws.callSid);
    });
  });
});

// 2b) Our Swahili listener: its finished sentences go to the same place.
if (SWAHILI_EARS) registerSwahiliEars(fastify, (callSid, text) => callerSaid(sessions.get(callSid), text));

// 3) Browser test phone (/phone), cheaper than real calls for testing.
registerBrowserTest(fastify);

// Listen on all interfaces so Caddy (in Docker) can reach us. ufw keeps 8080 closed to the internet.
fastify.listen({ port: PORT, host: "0.0.0.0" }).then(() => {
  console.log(`Server running at http://localhost:${PORT} and ${WS_URL}`);
}).catch((err) => {
  console.error(err);
  process.exit(1);
});
