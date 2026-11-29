import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchGatewayReferral } from "@/lib/api/llm-gateway";

// 邀请页：没开和老网关（404）都是「没有这个功能」，整块不显示；别的错误照常
// 抛，调用方留着上一份。

const TOKEN_KEY = "llm-gateway-oauth";
const BASE_URL_KEY = "llm-gateway-base-url";

function mockFetch(status: number, body: unknown) {
  const fetchMock = vi.fn(
    async (_url: string, _init: RequestInit) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
      }),
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem(BASE_URL_KEY, "https://gw.test");
  localStorage.setItem(
    TOKEN_KEY,
    JSON.stringify({ access_token: "access-token" }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("fetchGatewayReferral", () => {
  it("reads the invite page with the bearer token", async () => {
    const fetchMock = mockFetch(200, {
      enabled: true,
      code: "K7MQ2XPA",
      disabled: false,
      rebate_bps: 1000,
      first_order_discount_bps: 1000,
      rules: "好友用你的邀请码注册，首单立减 10%",
      invited_count: 3,
      earned_micros: 4_200_000,
      balance_micros: 4_200_000,
    });

    await expect(fetchGatewayReferral()).resolves.toEqual({
      code: "K7MQ2XPA",
      disabled: false,
      rebate_bps: 1000,
      first_order_discount_bps: 1000,
      rules: "好友用你的邀请码注册，首单立减 10%",
      invited_count: 3,
      earned_micros: 4_200_000,
      balance_micros: 4_200_000,
    });

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://gw.test/v1/referral");
    expect(init.method).toBe("GET");
    expect((init.headers as Record<string, string>).Authorization).toBe(
      "Bearer access-token",
    );
  });

  it("is null when the console has referrals off", async () => {
    mockFetch(200, { enabled: false });
    await expect(fetchGatewayReferral()).resolves.toBeNull();
  });

  it("is null on an older gateway without the endpoint", async () => {
    mockFetch(404, { error: "not_found" });
    await expect(fetchGatewayReferral()).resolves.toBeNull();
  });

  it("throws other failures so the caller keeps what it had", async () => {
    mockFetch(500, { error: "internal" });
    await expect(fetchGatewayReferral()).rejects.toMatchObject({
      status: 500,
    });
  });

  it("defaults missing totals to zero and keeps the disabled flag", async () => {
    mockFetch(200, { enabled: true, code: "K7MQ2XPA", disabled: true });
    await expect(fetchGatewayReferral()).resolves.toMatchObject({
      code: "K7MQ2XPA",
      disabled: true,
      rules: "",
      invited_count: 0,
      earned_micros: 0,
      balance_micros: 0,
    });
  });
});
