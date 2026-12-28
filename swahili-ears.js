// swahili-ears.js: our own Swahili listener.
//
// Twilio's built-in listeners can't hear Swahili, so we do it ourselves:
//   1. The TwiML asks Twilio to send a COPY of the caller's audio to /audio (a Media Stream).
//   2. We pass that audio, as it arrives, to ElevenLabs live speech-to-text (language: Swahili).
//   3. When ElevenLabs decides the caller has finished a sentence, it sends the text back,
//      and we hand it to the same code that used to handle Twilio's English transcripts.
// Twilio Conversation Relay still does the speaking (text-to-speech) and the interruptions.

import WebSocket from "ws";

const EL_URL = process.env.STT_URL || "wss://api.elevenlabs.io/v1/speech-to-text/realtime"; // STT_URL only for testing

// Settings, all optional in .env:
//   STT_LANGUAGE   language code for ElevenLabs (default "sw" = Swahili)
//   STT_MODEL      scribe_v2_realtime (default) or scribe_v3_live
//   STT_SILENCE    seconds of silence that end a sentence (default 1.0)
function elevenLabsUrl() {
  const params = new URLSearchParams({
    model_id: process.env.STT_MODEL || "scribe_v2_realtime",
    audio_format: "ulaw_8000", // exactly what Twilio sends: 8 kHz phone audio, no conversion needed
    language_code: process.env.STT_LANGUAGE || "sw",
    commit_strategy: "vad",    // ElevenLabs detects the end of each sentence for us
    vad_silence_threshold_secs: process.env.STT_SILENCE || "1.0",
  });
  return `${EL_URL}?${params}`;
}

// onSentence(callSid, text) is called with each finished sentence the caller said.
export function registerSwahiliEars(fastify, onSentence, { url = elevenLabsUrl, apiKey = () => process.env.ELEVENLABS_API_KEY } = {}) {
  fastify.register(async function (fastify) {
    fastify.get("/audio", { websocket: true }, (twilio) => {
      let callSid = null;
      let ears = null;       // the WebSocket to ElevenLabs
      let waiting = [];      // audio that arrives before ElevenLabs is ready

      const send = (payload) => {
        const msg = JSON.stringify({ message_type: "input_audio_chunk", audio_base_64: payload, commit: false, sample_rate: 8000 });
        if (ears && ears.readyState === WebSocket.OPEN) ears.send(msg);
        else if (waiting.push(msg) > 500) waiting.shift(); // keep at most 10 seconds
      };

      twilio.on("message", (data) => {
        const msg = JSON.parse(data);
        if (msg.event === "start") {
          callSid = msg.start.callSid;
          console.log("Swahili ears: audio started for", callSid);
          ears = new WebSocket(url(), { headers: { "xi-api-key": apiKey() } });
          ears.on("open", () => { waiting.forEach((m) => ears.send(m)); waiting = []; });
          ears.on("message", (raw) => {
            const ev = JSON.parse(raw);
            if (ev.message_type === "committed_transcript") {
              const text = (ev.text || "").trim();
              if (text) onSentence(callSid, text);
            } else if (ev.message_type === "session_started") {
              console.log("Swahili ears: ElevenLabs ready");
            } else if (ev.error) {
              console.error("Swahili ears error:", ev.message_type, ev.error);
            }
          });
          ears.on("error", (err) => console.error("Swahili ears connection error:", err.message));
          ears.on("close", (code) => console.log("Swahili ears closed", code));
        } else if (msg.event === "media") {
          send(msg.media.payload); // base64 μ-law audio, 20 ms per message
        } else if (msg.event === "stop") {
          if (ears) ears.close();
        }
      });

      twilio.on("close", () => { if (ears) ears.close(); });
    });
  });
}
