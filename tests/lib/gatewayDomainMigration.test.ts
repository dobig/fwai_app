import { describe, it, expect, vi, beforeEach } from "vitest";
import { getGatewayBaseURL } from "@/lib/api/llm-gateway";
import { migrateGatewayDomain } from "@/lib/gatewayDomainMigration";
import { GATEWAY_PROVIDER_ID } from "@/config/constants";
import type { Provider } from "@/types";

// 从 api.fwai.space 时代升级上来的安装：localStorage、网关条目和转发备份里都还
// 留着旧地址。token 不过期时不会走刷新同步，只能靠启动时这一遍。

const BASE_URL_KEY = "llm-gateway-base-url";
const TOKEN_KEY = "llm-gateway-oauth";

function claudeEntry(base: string): Provider {
  return {
    id: GATEWAY_PROVIDER_ID,
    name: "LLM Gateway",
    category: "custom",
    websiteUrl: base,
    settingsConfig: {
      env: {
        ANTHROPIC_AUTH_TOKEN: "tok",
        ANTHROPIC_BASE_URL: base,
        KEEP: "me",
      },
    },
    notes: `Endpoint: ${base}/v1/chat/completions`,
    createdAt: 1,
  } as Provider;
}

function fakeApi(opts: {
  entries?: Partial<Record<string, Provider>>;
  forwarding?: Partial<Record<string, string | null>>;
}) {
  return {
    getAll: vi.fn(async (app: string): Promise<Record<string, Provider>> => {
      const entry = opts.entries?.[app];
      return entry ? { [GATEWAY_PROVIDER_ID]: entry } : {};
    }),
    update: vi.fn(async () => true),
    isForwarding: vi.fn(
      async (app: string) => opts.forwarding?.[app] !== undefined,
    ),
    forwardingGatewayBaseUrl: vi.fn(
      async (app: string) => opts.forwarding?.[app] ?? null,
    ),
    refreshForwardingCredentials: vi.fn(async () => undefined),
  };
}

beforeEach(() => {
  localStorage.clear();
});

describe("getGatewayBaseURL", () => {
  it("reads a stored fwai.space gateway as its fwaii.com name", () => {
    localStorage.setItem(BASE_URL_KEY, "https://api.fwai.space/");
    expect(getGatewayBaseURL()).toBe("https://api.fwaii.com");
    localStorage.setItem(BASE_URL_KEY, "https://api-staging.fwai.space");
    expect(getGatewayBaseURL()).toBe("https://api-staging.fwaii.com");
  });

  it("keeps a custom gateway the user saved", () => {
    localStorage.setItem(BASE_URL_KEY, "http://127.0.0.1:8080/");
    expect(getGatewayBaseURL()).toBe("http://127.0.0.1:8080");
  });
});

describe("migrateGatewayDomain", () => {
  it("moves an install upgraded from api.fwai.space onto api.fwaii.com", async () => {
    localStorage.setItem(BASE_URL_KEY, "https://api.fwai.space");
    localStorage.setItem(TOKEN_KEY, JSON.stringify({ access_token: "tok" }));
    const api = fakeApi({
      entries: { claude: claudeEntry("https://api.fwai.space") },
      forwarding: { codex: "https://api.fwai.space" },
    });

    await migrateGatewayDomain(api);

    expect(api.update).toHaveBeenCalledTimes(1);
    expect(api.update).toHaveBeenCalledWith(
      claudeEntry("https://api.fwaii.com"),
      "claude",
    );
    expect(api.refreshForwardingCredentials).toHaveBeenCalledTimes(1);
    expect(api.refreshForwardingCredentials).toHaveBeenCalledWith(
      "codex",
      "tok",
      "https://api.fwaii.com",
    );
  });

  it("leaves entries and forwarding that already use the current gateway alone", async () => {
    localStorage.setItem(TOKEN_KEY, JSON.stringify({ access_token: "tok" }));
    localStorage.setItem(BASE_URL_KEY, "https://api.fwaii.com");
    const api = fakeApi({
      entries: { claude: claudeEntry("https://api.fwaii.com") },
      forwarding: { codex: "https://api.fwaii.com" },
    });

    await migrateGatewayDomain(api);

    expect(api.update).not.toHaveBeenCalled();
    expect(api.refreshForwardingCredentials).not.toHaveBeenCalled();
  });
});
