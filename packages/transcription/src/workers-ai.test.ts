import { expect, it } from "vitest";
import { decodeWorkersAiSpeechResponse, workersAiSpeechRequest } from "./workers-ai.js";

it("decodes the existing provider-neutral text envelope", () => {
  expect(decodeWorkersAiSpeechResponse({ text: "  Chop the onion.  " })).toEqual({
    _tag: "Decoded",
    text: "Chop the onion.",
  });
});

it("decodes the existing combined model-specific envelope consumed by Meal Planner", () => {
  expect(
    decodeWorkersAiSpeechResponse({
      segments: [
        {
          avg_logprob: -0.25,
          compression_ratio: 1.1,
          end: 1,
          no_speech_prob: 0.01,
          start: 0,
          temperature: 0,
          text: "Chop the onion.",
          words: [{ end: 0.5, start: 0, word: "Chop" }],
        },
      ],
      text: "Chop the onion.",
      transcription_info: {
        duration: 1,
        duration_after_vad: 0.9,
        language: "en",
        language_probability: 0.99,
      },
      vtt: "WEBVTT",
      word_count: 3,
    }),
  ).toEqual({ _tag: "Decoded", text: "Chop the onion." });
});

it("does not invent speech when absent, and refuses malformed data", () => {
  expect(decodeWorkersAiSpeechResponse({ text: "   " })).toEqual({ _tag: "Absent" });
  expect(decodeWorkersAiSpeechResponse({ text: 3 })).toMatchObject({ _tag: "Rejected" });
  expect(
    decodeWorkersAiSpeechResponse({
      text: "hello",
      segments: [{ start: -1, end: 2, text: "hello" }],
    }),
  ).toMatchObject({ _tag: "Rejected" });
});

it("bounds the input to the provider contract", () => {
  expect(workersAiSpeechRequest(new Uint8Array([0, 1]), "en")).toEqual({
    audio: "AAE=",
    condition_on_previous_text: false,
    language: "en",
    task: "transcribe",
    vad_filter: true,
  });
});
