import { readFileSync, writeFileSync } from "node:fs";
// shop.js: the shop's menu and the order "tools" Claude can use during a call.
//
// A tool is a normal JavaScript function plus a short description (name, what it
// does, what inputs it needs). We send the descriptions to Claude. When Claude
// decides it needs one, it asks us to run it, and we send back the result.

// The demo shop. Prices are in Kenya shillings (KES).
export const SHOP = {
  name: "Mama Wanjiku's Duka",
  area: "Kawangware, Nairobi",
  items: [
    { id: "unga-2kg",    name: "Unga wa ugali (maize flour) 2kg",  price: 190 },
    { id: "sukari-1kg",  name: "Sukari (sugar) 1kg",                price: 180 },
    { id: "mchele-1kg",  name: "Mchele (rice) 1kg",                 price: 220 },
    { id: "maziwa-500",  name: "Maziwa (milk) 500ml",               price: 65 },
    { id: "mkate-400",   name: "Mkate (bread) 400g",                price: 70 },
    { id: "mafuta-1l",   name: "Mafuta ya kupika (cooking oil) 1 litre", price: 350 },
    { id: "chai-100",    name: "Majani ya chai (tea leaves) 100g",  price: 60 },
    { id: "sabuni-bar",  name: "Sabuni ya kufulia (bar soap)",      price: 120 },
  ],
};

// The menu as plain text, for the system prompt, so Claude knows what exists and its prices.
export function menuText() {
  return SHOP.items.map((i) => `- ${i.id}: ${i.name}, ${i.price} shillings`).join("\n");
}

// Tool descriptions sent to Claude (Claude's tool-use format: name, description, input_schema).
export const TOOLS = [
  {
    name: "add_to_order",
    description: "Add an item from the menu to the caller's order, or change its quantity. Use the item id from the menu.",
    input_schema: {
      type: "object",
      properties: {
        item_id: { type: "string", description: "Menu item id, for example unga-2kg" },
        quantity: { type: "integer", minimum: 1, description: "How many the caller wants in total" },
      },
      required: ["item_id", "quantity"],
    },
  },
  {
    name: "remove_from_order",
    description: "Remove an item from the caller's order.",
    input_schema: {
      type: "object",
      properties: { item_id: { type: "string" } },
      required: ["item_id"],
    },
  },
  {
    name: "read_order",
    description: "Get the current order with quantities, line prices and the total. Use it before reading the order back to the caller.",
    input_schema: { type: "object", properties: {} },
  },
  {
    name: "confirm_order",
    description: "Confirm the order after the caller has clearly said yes to the items and total you read back. Returns an order number.",
    input_schema: {
      type: "object",
      properties: { customer_name: { type: "string", description: "Caller's name if they gave it" } },
    },
  },
];

// Works out the order summary from the session's order lines.
function summary(order) {
  const lines = order.map((l) => {
    const item = SHOP.items.find((i) => i.id === l.item_id);
    return { item: item.name, quantity: l.quantity, line_total: item.price * l.quantity };
  });
  const total = lines.reduce((sum, l) => sum + l.line_total, 0);
  return { lines, total_shillings: total };
}

// Order numbers are saved in a small file, so they keep counting up after a restart.
const ORDER_FILE = new URL("./order-number.txt", import.meta.url);
let nextOrderNumber = 101;
try { nextOrderNumber = Number(readFileSync(ORDER_FILE, "utf8")) || 101; } catch { /* first run: start at 101 */ }
function takeOrderNumber() {
  const n = nextOrderNumber++;
  try { writeFileSync(ORDER_FILE, String(nextOrderNumber)); } catch (err) { console.error("Could not save order number:", err.message); }
  return n;
}

// Runs one tool. "session" holds this call's order; "input" is what Claude sent.
// Always returns a plain object, which we send back to Claude as the tool result.
export function runTool(name, input, session) {
  session.order ??= [];
  const order = session.order;

  if (name === "add_to_order") {
    const item = SHOP.items.find((i) => i.id === input.item_id);
    if (!item) return { error: `No item with id ${input.item_id}. Offer something from the menu.` };
    const qty = Math.max(1, parseInt(input.quantity, 10) || 1);
    const line = order.find((l) => l.item_id === item.id);
    if (line) line.quantity = qty; else order.push({ item_id: item.id, quantity: qty });
    return { ok: true, ...summary(order) };
  }

  if (name === "remove_from_order") {
    session.order = order.filter((l) => l.item_id !== input.item_id);
    return { ok: true, ...summary(session.order) };
  }

  if (name === "read_order") {
    return summary(order);
  }

  if (name === "confirm_order") {
    if (order.length === 0) return { error: "The order is empty." };
    if (session.confirmed) return { ok: true, already_confirmed: true, order_number: session.confirmed.order_number };
    session.confirmed = { order_number: takeOrderNumber(), customer_name: input.customer_name || null, ...summary(order) };
    console.log("ORDER CONFIRMED:", JSON.stringify(session.confirmed));
    // Week 2 next steps: start the M-Pesa payment and send the owner a summary here.
    return { ok: true, order_number: session.confirmed.order_number, total_shillings: session.confirmed.total_shillings };
  }

  return { error: `Unknown tool ${name}` };
}
