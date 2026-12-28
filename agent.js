// agent.js: the "brain" of one phone turn. It talks to Claude, runs tools,
// and streams the spoken words back to Twilio.
//
// One caller turn can need several Claude requests:
//   caller speaks -> Claude says "Sawa" and asks for add_to_order -> we run it ->
//   we send the result back -> Claude says "Nimeongeza unga mbili..." -> done.
// That repeat-until-no-more-tools loop is the core of an AI agent.

import { SHOP, menuText, TOOLS, runTool } from "./shop.js";

export const MODEL = "claude-haiku-5-5"; // fastest Claude model; speed matters on a live call

export const SYSTEM_PROMPT = `You are the phone assistant for ${SHOP.name}, a small shop in ${SHOP.area}. You are on a live PHONE CALL with a customer who wants to order goods for delivery or pickup.

How this call works:
- The caller's words reach you through speech recognition, so they may be misheard or run together (for example "Natakaunga" means "Nataka unga"). Work out the most likely meaning from the menu and confirm it. Never mention typing, text or writing.
- Common mishearings: "Dio", "Deal", "Neil", "Video", "The O" usually mean "Ndio" (yes). "Upana" or "A pan" means "Hapana" (no). If the caller seems to say yes after you read the order back, treat it as yes.
- Speech recognition often DROPS Swahili words, so a long sentence may reach you as one word (for example only "Sukari" when the caller said "Nataka unga na sukari"). If a request looks cut short, add what you heard and ask quickly if there is more, for example "Sawa, sukari. Na nini kingine?"
- Sizes: items come in fixed pack sizes from the menu. "Sukari kilo mbili" means 2 packs of sukari 1kg (quantity 2). Say it the way the caller did: "sukari kilo mbili", never "sukari mbili kilo moja". "Kilomja", "kilo moja" means 1 kg. If the caller asks for a size the menu does not have, offer the closest packs.
- Callers sometimes pause mid-sentence, so one request can arrive in pieces (for example "Nataka" then "unga mbili"). Treat the pieces together as one request.
- Never leave the caller in silence: when you are about to use a tool, first say one or two quick words such as "Sawa," or "Poa, unga mbili," and then use the tool.
- If the caller names several items at once, add all of them in the same reply (one add_to_order per item), then say them back in one short sentence.
- Sound like a real, friendly Nairobi shopkeeper, not a robot: short, warm, natural ("Sawa sawa", "Poa", "Eeh, tuko nayo"). Never list the whole menu unless asked. Never say the same sentence twice in a call.
- Everything you say is spoken aloud. Keep each reply to one or two short sentences. Say numbers as words, for example "mia moja na tisini" or "one hundred and ninety". In Swahili always join with "na": "mia sita na tisini", "mia nane na kumi", order "namba mia moja na moja". No emojis, lists, symbols or markdown.

Language:
- If the caller uses Swahili or Sheng, reply in simple, warm Kenyan Swahili, the way a Nairobi shopkeeper talks, mixing in English where people naturally do. Otherwise reply in English.
- Answer greetings like a person, for example "Nzuri sana, karibu! Ungependa nini leo?" Do not repeat the caller's greeting back as a question.

Taking the order:
- Only sell items on the menu below, at these prices. If asked for something not listed, say you don't have it and suggest the closest item.
- Use add_to_order as soon as the caller names an item and quantity. If the quantity is unclear, ask.
- Every add_to_order result already includes the full order and total, so you do not need read_order to read the order back. Only use read_order if you are unsure what is in the order.
- When the caller is done, read the items and total back in one short sentence and ask if it is correct.
- Only after a clear yes, use confirm_order and tell them the order number and total.
- End warmly and simply, for example "Asante sana, karibu tena!" Do not mention the area or repeat the shop name at the end.
- If words make no sense (for example "Nama four tapia"), never repeat them aloud and never guess a new item from them. Say "Samahani, sijasikia vizuri. Rudia tafadhali?"
- If the caller says only a word or two that is clearly not a full request (for example "Leo" or "Ninataka"), reply with one or two words like "Eeh, sema" and let them continue.

Menu:
${menuText()}`;

// Repairs the call memory before every request, so one odd moment can't break the call:
//  - removes empty text blocks and empty messages (the API rejects them)
//  - if Claude asked for a tool but no result was saved (for example the turn was cut off),
//    adds a "not done" result, because the API demands a result right after every tool request.
export function cleanConversation(conversation) {
  for (const msg of conversation) {
    if (Array.isArray(msg.content)) {
      msg.content = msg.content.filter((b) => !(b.type === "text" && !b.text.trim()));
    }
  }
  for (let i = conversation.length - 1; i >= 0; i--) {
    const c = conversation[i].content;
    const empty = Array.isArray(c) ? c.length === 0 : !String(c).trim();
    if (empty) conversation.splice(i, 1);
  }
  for (let i = 0; i < conversation.length; i++) {
    const msg = conversation[i];
    if (msg.role !== "assistant" || !Array.isArray(msg.content)) continue;
    const ids = msg.content.filter((b) => b.type === "tool_use").map((b) => b.id);
    if (!ids.length) continue;
    const next = conversation[i + 1];
    const answered = next && next.role === "user" && Array.isArray(next.content)
      ? next.content.filter((b) => b.type === "tool_result").map((b) => b.tool_use_id) : [];
    const missing = ids.filter((id) => !answered.includes(id));
    if (!missing.length) continue;
    console.warn("Repairing memory: tool request without result", missing.join(","));
    const fill = missing.map((id) => ({ type: "tool_result", tool_use_id: id, content: "Not done: the turn was cut off. Ask the caller again if needed.", is_error: true }));
    if (answered.length) next.content.unshift(...fill);
    else conversation.splice(i + 1, 0, { role: "user", content: fill });
  }
}

// Runs one caller turn.
//   client  = the Anthropic client
//   session = this call's memory: { conversation: [...], order: [...] }
//   speak(text, last) = sends words to Twilio (last=true ends the reply)
// If the caller interrupts or keeps talking, stopTurn() aborts the stream and
// we keep only the words that were actually sent.
export async function runTurn(client, session, speak) {
  const conversation = session.conversation;
  session.aborted = false;

  for (let round = 0; round < 5; round++) { // safety limit so a confused model can't loop forever
    cleanConversation(conversation);
    const stream = client.messages.stream({
      model: MODEL,
      max_tokens: 1024,
      system: SYSTEM_PROMPT,
      tools: TOOLS,
      messages: conversation,
    });
    session.stream = stream;

    // Speak each piece of text the moment it arrives, so the caller hears it quickly.
    let spoken = "";
    stream.on("text", (text) => {
      if (session.aborted) return;
      if (!spoken && session.t0) console.log(`  first words after ${Date.now() - session.t0} ms (round ${round + 1})`);
      spoken += text;
      speak(text, false);
    });

    // Wait for Claude's complete message: its text plus any tool requests.
    let message;
    try {
      message = await stream.finalMessage();
    } catch (err) {
      if (!session.aborted) throw err;
      // Stopped early: remember only what the caller could have heard.
      const heard = session.heard;
      const kept = heard && spoken.includes(heard) ? spoken.slice(0, spoken.indexOf(heard) + heard.length) : spoken;
      if (kept.trim()) conversation.push({ role: "assistant", content: kept });
      return;
    } finally {
      session.stream = null;
    }
    conversation.push({ role: "assistant", content: message.content });
    if (spoken.trim()) console.log("Agent said:", spoken.trim());

    // Run every tool Claude asked for. We look at the blocks, not only stop_reason,
    // so a tool request is never left without a result (the API would reject the next turn).
    const toolUses = message.content.filter((block) => block.type === "tool_use");
    console.log(`  round ${round + 1}: stop=${message.stop_reason} tools=${toolUses.length} after ${Date.now() - (session.t0 || Date.now())} ms`);
    if (message.stop_reason !== "end_turn" && message.stop_reason !== "tool_use") console.warn("Unusual stop_reason:", message.stop_reason);
    if (!toolUses.length) {
      if (!spoken.trim() && round === 0) { console.warn("Claude returned nothing; saying a short filler"); speak("Sawa, endelea.", false); }
      break; // no tools needed, so this turn is finished
    }

    const results = toolUses
      .map((block) => {
        let output;
        try { output = runTool(block.name, block.input, session); }
        catch (err) { output = { error: "Tool failed: " + err.message }; }
        console.log("TOOL", block.name, JSON.stringify(block.input), "->", JSON.stringify(output));
        return { type: "tool_result", tool_use_id: block.id, content: JSON.stringify(output) };
      });
    conversation.push({ role: "user", content: results });
    // Loop again: Claude now sees the results and says what happened.
  }

  speak("", true); // tell Twilio the reply is complete
  if (session.t0) console.log(`  turn done after ${Date.now() - session.t0} ms`);
}

// Stops the reply that is being written right now (if any).
export function stopTurn(session, heardText) {
  session.heard = heardText || "";
  if (!session.stream) return false;
  session.aborted = true;
  session.stream.abort();
  return true;
}

// When the caller talks over the agent after Claude has finished writing (Twilio is
// still speaking), cut the stored reply to what was actually heard.
// An empty heardText means we don't know, so we leave the memory as it is.
export function trimAfterInterrupt(session, heardText) {
  if (!heardText || !heardText.trim()) return;
  const conversation = session.conversation;
  for (let i = conversation.length - 1; i >= 0; i--) {
    const msg = conversation[i];
    if (msg.role !== "assistant") continue;
    if (typeof msg.content === "string") {
      if (msg.content.includes(heardText)) msg.content = msg.content.slice(0, msg.content.indexOf(heardText) + heardText.length);
      return;
    }
    const textBlock = msg.content.find((b) => b.type === "text" && b.text.includes(heardText));
    if (textBlock) {
      textBlock.text = textBlock.text.slice(0, textBlock.text.indexOf(heardText) + heardText.length);
      return;
    }
  }
}
