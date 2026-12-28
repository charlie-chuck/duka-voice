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
- Everything you say is spoken aloud. Keep each reply to one or two short sentences. Say numbers as words, for example "mia moja tisini" or "one hundred and ninety". No emojis, lists, symbols or markdown.

Language:
- If the caller uses Swahili or Sheng, reply in simple, warm Kenyan Swahili, the way a Nairobi shopkeeper talks, mixing in English where people naturally do. Otherwise reply in English.
- Answer greetings like a person, for example "Nzuri sana, karibu! Ungependa nini leo?" Do not repeat the caller's greeting back as a question.

Taking the order:
- Only sell items on the menu below, at these prices. If asked for something not listed, say you don't have it and suggest the closest item.
- Use add_to_order as soon as the caller names an item and quantity. If the quantity is unclear, ask.
- When the caller is done, use read_order, read the items and total back, and ask if it is correct.
- Only after a clear yes, use confirm_order and tell them the order number and total.

Menu:
${menuText()}`;

// Runs one caller turn.
//   client  = the Anthropic client
//   session = this call's memory: { conversation: [...], order: [...] }
//   speak(text, last) = sends words to Twilio (last=true ends the reply)
export async function runTurn(client, session, speak) {
  const conversation = session.conversation;

  for (let round = 0; round < 5; round++) { // safety limit so a confused model can't loop forever
    const stream = client.messages.stream({
      model: MODEL,
      max_tokens: 400,
      system: SYSTEM_PROMPT,
      tools: TOOLS,
      messages: conversation,
    });

    // Speak each piece of text the moment it arrives, so the caller hears it quickly.
    stream.on("text", (text) => speak(text, false));

    // Wait for Claude's complete message: its text plus any tool requests.
    const message = await stream.finalMessage();
    conversation.push({ role: "assistant", content: message.content });

    if (message.stop_reason !== "tool_use") break; // no tools needed, so this turn is finished

    // Run every tool Claude asked for and send all the results back in one message.
    const results = message.content
      .filter((block) => block.type === "tool_use")
      .map((block) => {
        const output = runTool(block.name, block.input, session);
        console.log("TOOL", block.name, JSON.stringify(block.input), "->", JSON.stringify(output));
        return { type: "tool_result", tool_use_id: block.id, content: JSON.stringify(output) };
      });
    conversation.push({ role: "user", content: results });
    // Loop again: Claude now sees the results and says what happened.
  }

  speak("", true); // tell Twilio the reply is complete
}

// When the caller talks over the agent, Twilio tells us how much was actually heard.
// We cut the last spoken text to that point, so Claude's memory matches what the caller heard.
export function trimAfterInterrupt(session, heardText) {
  const conversation = session.conversation;
  for (let i = conversation.length - 1; i >= 0; i--) {
    const msg = conversation[i];
    if (msg.role !== "assistant") continue;
    const textBlock = Array.isArray(msg.content)
      ? msg.content.find((b) => b.type === "text" && b.text.includes(heardText))
      : null;
    if (textBlock) {
      textBlock.text = textBlock.text.slice(0, textBlock.text.indexOf(heardText) + heardText.length);
      return;
    }
  }
}
