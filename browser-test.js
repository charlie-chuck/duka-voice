// Browser test phone: call your agent from a web page instead of a real phone (much cheaper).
import twilio from "twilio";
import { readFileSync } from "fs";

const SDK_JS = readFileSync(new URL("./node_modules/@twilio/voice-sdk/dist/twilio.min.js", import.meta.url));

const PAGE = `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Duka Voice test phone</title>
<style>body{font-family:system-ui,sans-serif;max-width:420px;margin:40px auto;padding:0 16px}
button{font-size:20px;padding:12px 24px;margin:8px 8px 8px 0;border-radius:8px;border:0;color:#fff}
#call{background:#0E8A7E}#hang{background:#E0313B}input{font-size:18px;padding:8px;width:140px}
#log{margin-top:16px;color:#444;white-space:pre-line}</style></head><body>
<h2>Duka Voice test phone</h2>
<p>PIN: <input id="pin" type="password" autocomplete="off"></p>
<button id="call">Call</button><button id="hang" disabled>Hang up</button>
<div id="log">Ready.</div>
<script src="/twilio.min.js"></script>
<script>
let device, call;
const log = (t) => document.getElementById("log").textContent = t;
document.getElementById("call").onclick = async () => {
  try {
    log("Getting token...");
    const r = await fetch("/token?pin=" + encodeURIComponent(document.getElementById("pin").value));
    if (!r.ok) return log("Wrong PIN or server error (" + r.status + ").");
    const { token } = await r.json();
    device = new Twilio.Device(token, { logLevel: 1 });
    log("Calling... allow the microphone if the browser asks.");
    call = await device.connect();
    call.on("accept", () => { log("Connected. Talk now."); document.getElementById("hang").disabled = false; });
    call.on("disconnect", () => { log("Call ended."); document.getElementById("hang").disabled = true; });
    call.on("error", (e) => log("Error: " + e.message));
  } catch (e) { log("Error: " + e.message); }
};
document.getElementById("hang").onclick = () => { if (call) call.disconnect(); };
</script></body></html>`;

export function registerBrowserTest(fastify) {
  const { TWILIO_ACCOUNT_SID, TWILIO_API_KEY, TWILIO_API_SECRET, TWIML_APP_SID, BROWSER_PIN } = process.env;

  fastify.get("/phone", async (req, reply) => reply.type("text/html").send(PAGE));
  fastify.get("/twilio.min.js", async (req, reply) => reply.type("application/javascript").send(SDK_JS));

  fastify.get("/token", async (req, reply) => {
    if (!BROWSER_PIN || req.query.pin !== BROWSER_PIN) return reply.code(403).send({ error: "bad pin" });
    const AccessToken = twilio.jwt.AccessToken;
    const token = new AccessToken(TWILIO_ACCOUNT_SID, TWILIO_API_KEY, TWILIO_API_SECRET, { identity: "browser-tester", ttl: 600 });
    token.addGrant(new AccessToken.VoiceGrant({ outgoingApplicationSid: TWIML_APP_SID, incomingAllow: false }));
    return { token: token.toJwt() };
  });
}
