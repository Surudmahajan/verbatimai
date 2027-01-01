import { afterEach, expect, test } from "vitest";
import { GET } from "@/app/api/health/route";

const saved = { ...process.env };
afterEach(() => {
  process.env = { ...saved };
});
const health = async () => (await (await GET()).json()) as Record<string, unknown>;

test("health never leaks keys", async () => {
  Object.assign(process.env, { OPENROUTER_API_KEY: "secret-openrouter", NVIDIA_API_KEY: "", TAVILY_API_KEY: "secret-tavily" });
  const body = await health();
  expect([body.status, body.keys_configured]).toEqual(["ok", true]);
  expect(body.llm_providers).toEqual(["OpenRouter"]);
  expect(JSON.stringify(body)).not.toContain("secret");
});

test("health reports missing keys", async () => {
  Object.assign(process.env, {
    OPENROUTER_API_KEY: "",
    NVIDIA_API_KEY: "",
    TAVILY_API_KEY: "",
    PARALLEL_API_KEY: "",
    SERPER_API_KEY: "",
    JINA_API_KEY: "",
  });
  expect((await health()).keys_configured).toBe(false);
});

test("Serper or Parallel search key satisfies keys_configured without Tavily", async () => {
  Object.assign(process.env, {
    OPENROUTER_API_KEY: "",
    NVIDIA_API_KEY: "secret-nv",
    TAVILY_API_KEY: "",
    PARALLEL_API_KEY: "secret-parallel",
    SERPER_API_KEY: "secret-serper",
    JINA_API_KEY: "",
    SEARCH_PROVIDERS: "parallel,serper",
  });
  const body = await health();
  expect(body.keys_configured).toBe(true);
  expect(body.search_providers).toEqual(["Parallel", "Serper"]);
  expect(JSON.stringify(body)).not.toContain("secret");
});

test("NVIDIA alone is enough", async () => {
  Object.assign(process.env, { OPENROUTER_API_KEY: "", NVIDIA_API_KEY: "secret-nv", TAVILY_API_KEY: "secret-tavily" });
  const body = await health();
  expect(body.keys_configured).toBe(true);
  expect(body.llm_providers).toEqual(["NVIDIA"]);
});

test("NVIDIA is prioritized ahead of OpenRouter when both keys exist", async () => {
  Object.assign(process.env, { OPENROUTER_API_KEY: "secret-or", NVIDIA_API_KEY: "secret-nv", TAVILY_API_KEY: "secret-tavily" });
  const body = await health();
  expect(body.llm_providers).toEqual(["NVIDIA", "OpenRouter"]);
});

test("speech is optional", async () => {
  process.env.STT_BASE_URL = "";
  expect((await health()).speech_configured).toBe(false);
});
