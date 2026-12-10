import { describe, expect, it } from "vitest";
import {
  acknowledgementReply,
  isAcknowledgementText,
  isHumanLinkedInReply,
  isLinkedInReaction,
  type LinkedInMessage,
} from "../src/index.ts";

const note = {
  direction: "outbound" as const,
  body: "hey Mara - building in data tooling. Would be good to connect.",
};
const reply = (body: string) => ({ direction: "inbound" as const, body, human: true });

describe("isAcknowledgementText", () => {
  it.each([
    "Definitely",
    "Happy to connect.",
    "Good to connect J",
    "I'm happy to connect, J.",
    "With pleasure",
    "👍",
    "🙌🏽",
    "Encantado de conectar",
    "Gerne, freut mich!",
    "よろしくお願いします",
  ])("reads %j as a pleasantry", (text) => {
    expect(isAcknowledgementText(text)).toBe(true);
  });

  it.each([
    "How does billing work?",
    "¿Qué hacéis exactamente？",
    "Send it to mara@example.com",
    "acme.io",
    "1730 works",
    "Thanks for connecting. We are rebuilding our whole data platform this quarter and I would like to hear more",
    "",
  ])("reads %j as something to answer", (text) => {
    expect(isAcknowledgementText(text)).toBe(false);
  });
});

describe("acknowledgementReply", () => {
  it("returns their pleasantry after a connection note", () => {
    expect(acknowledgementReply([note, reply("Definitely")], "interested")).toEqual({
      text: "Definitely",
    });
    expect(
      acknowledgementReply([note, reply("Hi Sam,"), reply("happy to connect :)")], null),
    ).toEqual({ text: "Hi Sam,\nhappy to connect :)" });
  });

  it("is null when the short reply answers a question we asked", () => {
    const asked = { direction: "outbound" as const, body: "want me to run a small version?" };
    expect(acknowledgementReply([note, asked, reply("yes")], "interested")).toBeNull();
  });

  it("is null for a label that names a request or a refusal", () => {
    expect(acknowledgementReply([note, reply("See you Friday!")], "meeting")).toBeNull();
    expect(acknowledgementReply([note, reply("No thanks")], "not_interested")).toBeNull();
  });

  it("ignores messages that are not theirs to answer and needs one of theirs", () => {
    expect(acknowledgementReply([note], null)).toBeNull();
    expect(
      acknowledgementReply([note, { ...reply("Away until Monday"), human: false }], null),
    ).toBeNull();
  });

  it("is null once the conversation is under way", () => {
    const earlier = [reply("We run ingestion on Kafka"), reply("and dbt"), reply("and Airflow")];
    expect(
      acknowledgementReply(
        [note, ...earlier, { ...note, body: "nice stack." }, reply("thanks")],
        null,
      ),
    ).toBeNull();
  });
});

describe("LinkedIn reactions", () => {
  const message = (text: string, sender = "Mara Quist"): LinkedInMessage =>
    ({
      id: "m",
      conversation_id: "c",
      direction: "inbound",
      sender_provider_id: "p",
      sender_name: sender,
      text,
      sent_at: "2026-12-01T00:00:00Z",
      attachments: [],
      deleted: false,
    }) as unknown as LinkedInMessage;

  it("recognises the provider's reaction text", () => {
    expect(isLinkedInReaction("Mara reacted 👍", "Mara Quist")).toBe(true);
    expect(isLinkedInReaction("Mara reacted ❤️")).toBe(true);
    expect(isLinkedInReaction("Mara reacted 🫡", "Mara Quist ☁️ ")).toBe(true);
    expect(isLinkedInReaction("the team reacted 👍", "Mara Quist")).toBe(false);
    expect(isLinkedInReaction("Mara reacted well to the demo 👍", "Mara Quist")).toBe(false);
  });

  it("counts a reaction as a reply, and as one that asks for nothing", () => {
    expect(isHumanLinkedInReply(message("Mara reacted 🤝"))).toBe(true);
    const long = "Maria Fernanda de los Santos Ortega y Villanueva Ruiz reacted 👍";
    expect(acknowledgementReply([note, reply(long)], "other")).toEqual({ text: long });
    expect(acknowledgementReply([note, reply(long), reply("When can we talk?")], null)).toBeNull();
  });
});
