import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { QueryClientProvider } from "@tanstack/react-query";
import { LlmGatewaySubscriptionDock } from "@/components/llm-gateway/LlmGatewaySubscriptionDock";
import { formatPlanDate } from "@/components/llm-gateway/planCatalog";
import { formatWeekReset } from "@/components/llm-gateway/grantWeeks";
import {
  ActiveAppProvider,
  useActiveApp,
} from "@/components/active-app-provider";
import * as gateway from "@/lib/api/llm-gateway";
import { GatewayApiError } from "@/lib/api/llm-gateway";
import { providersApi, settingsApi, type AppId } from "@/lib/api";
import { requestToggleForwarding } from "@/lib/apps";
import { createTestQueryClient } from "../utils/testQueryClient";
import { recordUpgradeSignal, resetUpgradeSignal } from "@/lib/clientUpgrade";

// 这些 case 围绕两个问题：
// 1. 本地缓存的 subscription 是登录那一刻的快照，管理员在后台开通套餐不经过
//    客户端。凡是拿 isActive 挡住用户的地方，都必须先跟服务端对一次账。
// 2. 转发只该动当前选中的那个 CLI，切走时把上一个还原回去。
const toasts = vi.hoisted(() => ({
  error: vi.fn(),
  info: vi.fn(),
  success: vi.fn(),
  warning: vi.fn(),
}));

vi.mock("sonner", () => ({ toast: toasts }));

const LOGIN_KEY = "llm-gateway-login";
const TOKEN_KEY = "llm-gateway-oauth";
const DOCK_OPEN_KEY = "llm-gateway-dock-open";

function seedLoggedOutOfPlan() {
  // 已登录、缓存说「未开通」——被管理员升级前客户端看到的正是这个状态。
  const login: gateway.GatewayLoginResult = {
    token_type: "Bearer",
    access_token: "access-token",
    refresh_token: "refresh-token",
    expires_in: 3600,
    user: {
      id: "user_1",
      username: "tester",
      email: "tester@example.com",
      role: "user",
      email_verified: true,
    },
    account: { id: "acct_1" },
    subscription: { active: false },
  };
  localStorage.setItem(LOGIN_KEY, JSON.stringify(login));
  localStorage.setItem(TOKEN_KEY, JSON.stringify(login));
  localStorage.setItem(DOCK_OPEN_KEY, "1");
}

/** 已登录且套餐是开着的——不需要跟服务端对账就能直接开转发。 */
function seedActivePlan() {
  seedLoggedOutOfPlan();
  const login = JSON.parse(localStorage.getItem(LOGIN_KEY)!);
  login.subscription = { active: true, tier: "starter" };
  localStorage.setItem(LOGIN_KEY, JSON.stringify(login));
}

const TIER_LABELS: Record<string, string> = {
  starter: "$20",
  pro: "$100",
  business: "$200",
  extra: "加量包",
};

/**
 * 服务端给一种 action 写的结账页文案，照网关的样子写一份像样的。结账页上的
 * 句子全部来自报价（网关 CONTRACT「Display copy」），这里的 case 断言的是
 * 「客户端原样显示、把日期占位符按本地时区填上」，不是这些句子本身。
 */
function serverQuoteCopy(
  action: gateway.GatewayPlanQuote["action"],
  targetTier: string,
): Partial<gateway.GatewayPlanQuote> {
  const label = TIER_LABELS[targetTier] ?? targetTier;
  switch (action) {
    case "upgrade_now":
      return {
        headline: `立即升级到 ${label}，旧套餐剩余价值已折算抵扣 $0`,
        summary: `换档到 ${label}`,
      };
    case "renew":
      return {
        headline: `续费 ${label}，有效期延长至 {new_valid_until}`,
        summary: `${label} 续费`,
      };
    case "queue":
      return {
        headline: `当前套餐到期后（{new_valid_from}）自动切换到 ${label}`,
        summary: `排队切换到 ${label}`,
        notice:
          "此操作不退款。切换前当前套餐照常可用；之后如果改主意，这笔费用会全额折算抵扣新套餐。",
        confirm_title: "确认排队切换套餐？",
        confirm_message: `当前套餐到期后（{new_valid_from}）自动切换到 ${label}。\n\n此操作不退款。\n\n切换前当前套餐照常可用，额度不受影响。`,
      };
    case "extra":
      return {
        headline: "加量包立即生效，与当前套餐额度叠加",
        summary: "加量包 2 单位",
      };
    default:
      return { headline: `立即生效：${label}`, summary: `${label} 套餐` };
  }
}

/**
 * 桩一次服务端报价。付款前必须先拿到报价 —— 拿不到就不放行，所以凡是走到
 * 下单的 case 都要先桩这个。文案按 action 补一份服务端会给的（patch 里写了
 * 的以 patch 为准）。
 */
function mockQuote(patch: Partial<gateway.GatewayPlanQuote> = {}) {
  const action = patch.action ?? "activate_now";
  const target = patch.target_tier ?? "pro";
  return vi.spyOn(gateway, "fetchPlanQuote").mockResolvedValue({
    action: "activate_now",
    credit_applied_micros: 0,
    amount_due_micros: 100_000_000,
    amount_cents: 72000,
    new_valid_until: "2026-08-31T12:00:00Z",
    resulting_balance_micros: 0,
    current_tier: "",
    target_tier: "pro",
    ...serverQuoteCopy(action, target),
    ...patch,
  });
}

/**
 * 服务端目录（GET /v1/plans）。购买屏上的每个金额都从这里来，所以价格故意
 * 给成和档位名不同的数：断言里出现的金额如果是客户端自己算的或写死的，
 * 就会和这里对不上。
 */
function catalogPrice(
  period: string,
  charge: number,
  list: number,
  perUnit: number,
  unit: "month" | "week" = "month",
): gateway.GatewayPeriodPrice {
  return {
    period,
    charge_micros: charge * 1_000_000,
    list_micros: list * 1_000_000,
    savings_micros: (list - charge) * 1_000_000,
    per_unit_micros: perUnit * 1_000_000,
    per_unit: unit,
  };
}

function tierPrices(monthly: number): gateway.GatewayPeriodPrice[] {
  return [
    catalogPrice("1m", monthly, monthly, monthly),
    catalogPrice("3m", monthly * 3, monthly * 3, monthly),
    catalogPrice("6m", monthly * 6 * 0.95, monthly * 6, monthly * 0.95),
    catalogPrice("12m", monthly * 12 * 0.9, monthly * 12, monthly * 0.9),
  ];
}

// 目录里服务端写好的展示文案（网关 CONTRACT「Display copy」），照线上的样子。
const COPY: gateway.GatewayPurchaseCopy = {
  vendor_note: "两家的套餐互相独立，额度只能用于对应的模型",
  extra_effect: "立即生效，与当前套餐额度叠加",
  by_vendor: {
    claude: {
      subscription_title: "更换 / 续费套餐",
      subscription_hint: "升档、续费立即生效，降档到期后生效",
      extra_hint: "立即生效，额度叠加，不影响当前套餐",
      extra_blocked: "",
    },
    openai: {
      subscription_title: "订阅套餐",
      subscription_hint: "按月付费，立即生效",
      extra_hint: "需先订阅 GPT 套餐，赠送额度不算",
      extra_blocked: "需要先订阅 GPT 套餐才能购买 GPT 加量包（赠送额度不算）",
    },
  },
};

const CATALOG: gateway.GatewayPlanCatalog = {
  plans: [
    {
      id: "starter",
      name: "$20",
      price_usd_micros: 20_000_000,
      prices: tierPrices(20),
      blurb: "Starter",
      description: "Starter · 适合大部分普通用户",
      badge: "",
    },
    {
      id: "pro",
      name: "$100",
      price_usd_micros: 100_000_000,
      prices: tierPrices(100),
      blurb: "5× Starter 用量",
      description: "5× Starter 用量",
      badge: "最受欢迎",
    },
    {
      id: "business",
      name: "$200",
      price_usd_micros: 200_000_000,
      prices: tierPrices(200),
      blurb: "10× Starter 用量",
      description: "10× Starter 用量",
      badge: "",
    },
  ],
  periods: [
    {
      key: "1w",
      label: "1 周",
      days: 7,
      discount_bps: 10000,
      extra_only: true,
    },
    {
      key: "2w",
      label: "2 周",
      days: 14,
      discount_bps: 10000,
      extra_only: true,
    },
    {
      key: "3w",
      label: "3 周",
      days: 21,
      discount_bps: 10000,
      extra_only: true,
    },
    {
      key: "1m",
      label: "1 个月",
      days: 30,
      discount_bps: 10000,
      extra_only: false,
    },
    {
      key: "3m",
      label: "3 个月",
      days: 90,
      discount_bps: 10000,
      extra_only: false,
    },
    {
      key: "6m",
      label: "6 个月",
      days: 180,
      discount_bps: 9500,
      extra_only: false,
    },
    {
      key: "12m",
      label: "12 个月",
      days: 360,
      discount_bps: 9000,
      extra_only: false,
    },
  ],
  vendor_details: [
    {
      id: "claude",
      label: "Claude",
      blurb: "Claude 系列模型 · Claude Code / Desktop",
    },
    { id: "openai", label: "GPT", blurb: "GPT 系列模型 · Codex" },
  ],
  copy: COPY,
  extra: {
    unit_price_micros: 20_000_000,
    max_units: 99,
    prices: [
      catalogPrice("1w", 5, 5, 5, "week"),
      catalogPrice("2w", 10, 10, 5, "week"),
      catalogPrice("3w", 15, 15, 5, "week"),
      catalogPrice("1m", 20, 20, 20),
      catalogPrice("3m", 60, 60, 20),
      catalogPrice("6m", 120, 120, 20),
      catalogPrice("12m", 240, 240, 20),
    ],
    // 这份目录没有步长规则（老规则 1–99 任选），服务端的说明也就这么写。
    units_rule_text: "请输入 1–99 的整数",
    units_text: "{units} 单位 = {units}× Starter 的用量，叠加在当前套餐之上",
  },
};

/** 服务端说：套餐是开着的（管理员刚开的）。 */
function serverSaysActive() {
  return {
    subscription: {
      active: true,
      tier: "starter",
      valid_until: "2099-01-01T00:00:00Z",
    },
    user: {
      id: "user_1",
      username: "tester",
      email: "tester@example.com",
      role: "user" as const,
      email_verified: true,
    },
  };
}

// 切 app 的入口。用真的 context 而不是重挂组件——切 app 走的是 activeApp 变化那条
// 路径，重挂等于换了一个新组件，测不到状态该不该跟着变。
function SwitchTo({ app }: { app: AppId }) {
  const { setActiveApp } = useActiveApp();
  return <button onClick={() => setActiveApp(app)}>切到 {app}</button>;
}

function renderDock(activeApp: AppId = "claude", ...switchTo: AppId[]) {
  return render(
    <QueryClientProvider client={createTestQueryClient()}>
      <ActiveAppProvider initialApp={activeApp}>
        {switchTo.map((app) => (
          <SwitchTo key={app} app={app} />
        ))}
        <LlmGatewaySubscriptionDock />
      </ActiveAppProvider>
    </QueryClientProvider>,
  );
}

const startButton = () => screen.findByText(/^开启转发/);

beforeEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
  // 升级信号存在模块级，不清会漏到后面的 case 里把购买入口一直挡着。
  resetUpgradeSignal();
  toasts.error.mockClear();
  toasts.info.mockClear();
  toasts.success.mockClear();
  toasts.warning.mockClear();
  // 购买屏拿不到目录就不显示任何档位，所以默认给一份。
  vi.spyOn(gateway, "fetchPlanCatalog").mockResolvedValue(CATALOG);
  // 用量在这些 case 里不是重点，但组件挂载就会拉，给个空窗口避免噪音。
  vi.spyOn(gateway, "fetchGatewayUsage").mockResolvedValue({
    five_hour: null,
    seven_day: null,
  });
  // 默认不是组织成员（404 → null），界面和以前一样。组织成员的 case 自己覆盖。
  vi.spyOn(gateway, "fetchGatewayOrganization").mockResolvedValue(null);
  // 默认没有邀请功能（控制台没开或老网关），界面和以前一样。
  vi.spyOn(gateway, "fetchGatewayReferral").mockResolvedValue(null);
  vi.spyOn(providersApi, "isForwarding").mockResolvedValue(false);
  vi.spyOn(providersApi, "getAll").mockResolvedValue({});
  vi.spyOn(providersApi, "add").mockResolvedValue(undefined as never);
  vi.spyOn(providersApi, "update").mockResolvedValue(undefined as never);
  vi.spyOn(providersApi, "startForwarding").mockResolvedValue(
    undefined as never,
  );
  vi.spyOn(providersApi, "stopForwarding").mockResolvedValue(
    undefined as never,
  );
  vi.spyOn(providersApi, "removeManaged").mockResolvedValue(true);
  vi.spyOn(providersApi, "updateTrayMenu").mockResolvedValue(
    undefined as never,
  );
  // 面板里的「开启转发」按钮只在高级模式下出现。下面大部分 case 测的是那个按钮，
  // 默认开着高级模式；简洁模式（主界面卡片派发请求）单独一组。
  vi.spyOn(settingsApi, "get").mockResolvedValue({
    showInTray: true,
    minimizeToTrayOnClose: true,
    advancedMode: true,
  });
});

describe("LlmGatewaySubscriptionDock 开启转发", () => {
  it("缓存说未开通、服务端说已开通时，直接开启转发而不是催购买", async () => {
    seedLoggedOutOfPlan();
    const active = serverSaysActive();
    const fetchSub = vi
      .spyOn(gateway, "fetchGatewaySubscription")
      .mockResolvedValue({
        ...active,
        subscription: {
          ...active.subscription,
          // 徽标上的档位名是服务端给这张套餐写的 label。
          plans: [
            {
              grant_id: "g_admin_starter",
              tier: "starter",
              label: "$20",
              role: "subscription" as const,
              usage_micros_per_5h: 20_000_000,
              usage_micros_per_week: 100_000_000,
              valid_from: "2026-07-01T00:00:00Z",
              valid_until: "2099-01-01T00:00:00Z",
            },
          ],
        },
      });

    renderDock();
    await userEvent.click(await startButton());

    await waitFor(() => expect(fetchSub).toHaveBeenCalled());
    // 服务端已放行 —— 不该再被前端的陈旧状态挡在门外。
    await waitFor(() =>
      expect(providersApi.startForwarding).toHaveBeenCalled(),
    );
    expect(toasts.info).not.toHaveBeenCalledWith("请先购买会员再开启转发");
    // 徽标同步刷新成管理员开的套餐（「我的套餐」里那一行也是 $20）。
    expect((await screen.findAllByText("$20")).length).toBeGreaterThan(0);
  });

  it("服务端确认没有套餐时，才提示购买", async () => {
    seedLoggedOutOfPlan();
    vi.spyOn(gateway, "fetchGatewaySubscription").mockResolvedValue({
      subscription: { active: false },
    });

    renderDock();
    await userEvent.click(await startButton());

    await waitFor(() =>
      expect(toasts.info).toHaveBeenCalledWith("请先购买会员再开启转发"),
    );
    expect(providersApi.startForwarding).not.toHaveBeenCalled();
  });

  it("网络失败时不谎称需要购买", async () => {
    seedLoggedOutOfPlan();
    vi.spyOn(gateway, "fetchGatewaySubscription").mockRejectedValue(
      new TypeError("Failed to fetch"),
    );

    renderDock();
    await userEvent.click(await startButton());

    // 断网时「请先购买会员」是假话，会把已付费的人推去重复下单。
    await waitFor(() =>
      expect(toasts.error).toHaveBeenCalledWith(
        "无法确认套餐状态，请检查网络后重试",
      ),
    );
    expect(toasts.info).not.toHaveBeenCalledWith("请先购买会员再开启转发");
    expect(providersApi.startForwarding).not.toHaveBeenCalled();
  });

  it("401 先换 token 再重试，不把登录过期误判成没有套餐", async () => {
    seedLoggedOutOfPlan();
    const fetchSub = vi
      .spyOn(gateway, "fetchGatewaySubscription")
      .mockRejectedValueOnce(new GatewayApiError(401, ""))
      .mockResolvedValueOnce(serverSaysActive());
    const refresh = vi.spyOn(gateway, "refreshGatewayToken").mockResolvedValue({
      token_type: "Bearer",
      access_token: "new-access-token",
      refresh_token: "refresh-token",
      expires_in: 3600,
    });

    renderDock();
    await userEvent.click(await startButton());

    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(fetchSub).toHaveBeenCalledTimes(2);
    await waitFor(() =>
      expect(providersApi.startForwarding).toHaveBeenCalled(),
    );
  });
});

// 转发是按 app 隔离的：用户可以让 Claude 走网关，Codex 继续用他自己的配置。
// 以前这里遍历 claude+codex，两个 app 的 live 配置会被一起改写。
describe("LlmGatewaySubscriptionDock 按 app 隔离", () => {
  it("选中 Claude 时只写 Claude 的配置，绝不碰 Codex", async () => {
    seedActivePlan();

    renderDock("claude");
    await userEvent.click(await startButton());

    await waitFor(() =>
      expect(providersApi.startForwarding).toHaveBeenCalledTimes(1),
    );
    expect(providersApi.startForwarding).toHaveBeenCalledWith(
      expect.anything(),
      "claude",
      expect.any(String),
      expect.any(String),
    );
    const apps = vi
      .mocked(providersApi.startForwarding)
      .mock.calls.map((c) => c[1]);
    expect(apps).not.toContain("codex");
    // 条目也只补当前 app：后端的 add 在没有 current 时会顺手写 live。
    const addedApps = vi.mocked(providersApi.add).mock.calls.map((c) => c[1]);
    expect(addedApps).not.toContain("codex");
  });

  it("选中 Codex 时只写 Codex 的配置", async () => {
    seedActivePlan();

    renderDock("codex");
    await userEvent.click(await startButton());

    await waitFor(() =>
      expect(providersApi.startForwarding).toHaveBeenCalledTimes(1),
    );
    expect(providersApi.startForwarding).toHaveBeenCalledWith(
      expect.anything(),
      "codex",
      expect.any(String),
      expect.any(String),
    );
  });

  it("按钮反映的是当前 app 自己的状态", async () => {
    seedActivePlan();
    // Claude 在转发，Codex 没有。选中 Codex 时按钮该是「开启转发」。
    vi.mocked(providersApi.isForwarding).mockImplementation(async (app) =>
      app === "claude" ? true : false,
    );

    renderDock("codex");

    expect(await screen.findByText(/^开启转发（Codex）/)).toBeInTheDocument();
  });

  it("结束转发只还原当前 app", async () => {
    seedActivePlan();
    vi.mocked(providersApi.isForwarding).mockResolvedValue(true);

    renderDock("claude");
    await userEvent.click(await screen.findByText(/^结束转发/));

    await waitFor(() =>
      expect(providersApi.stopForwarding).toHaveBeenCalledWith("claude"),
    );
    const apps = vi
      .mocked(providersApi.stopForwarding)
      .mock.calls.map((c) => c[0]);
    expect(apps).not.toContain("codex");
  });

  it("Gemini 不支持转发：按钮置灰且点不动", async () => {
    seedActivePlan();

    renderDock("gemini");
    const button = await screen.findByText(/暂不支持转发/);

    expect(button).toBeDisabled();
    await userEvent.click(button);
    expect(providersApi.startForwarding).not.toHaveBeenCalled();
    // 连条目都不该往 Gemini 的列表里补。
    const addedApps = vi.mocked(providersApi.add).mock.calls.map((c) => c[1]);
    expect(addedApps).not.toContain("gemini");
  });
});

// 隔离之后每个 app 的配置互不影响，切走还去停掉就是多余的干预：用户在 Claude 上
// 开了转发，切去 Codex 看一眼再切回来，转发本就该还在。
describe("LlmGatewaySubscriptionDock 切换 app", () => {
  it("切到别的 CLI 时不动上一个的转发", async () => {
    seedActivePlan();
    vi.mocked(providersApi.isForwarding).mockResolvedValue(true);

    renderDock("claude", "codex");
    // 等首次状态读完，确认 Claude 确实在转发中，否则「没被停掉」是废断言。
    await screen.findByText(/^结束转发/);

    await userEvent.click(screen.getByText("切到 codex"));

    // 面板换成了 Codex 的状态（同样在转发中，mock 对两个 app 都返回 true）。
    await screen.findByText("结束转发（Codex）");
    // 关键：Claude 那边一个字节都没动，也没弹「已结束并还原」。
    expect(providersApi.stopForwarding).not.toHaveBeenCalled();
    expect(providersApi.startForwarding).not.toHaveBeenCalled();
    expect(toasts.info).not.toHaveBeenCalledWith(
      expect.stringContaining("转发已结束"),
    );
  });

  it("切回来时转发还在", async () => {
    seedActivePlan();
    vi.mocked(providersApi.isForwarding).mockImplementation(
      async (app) => app === "claude",
    );

    renderDock("claude", "codex", "claude");
    await screen.findByText("结束转发（Claude Code）");

    // 去 Codex 看一眼：它自己没转发，按钮是「开启转发」。
    await userEvent.click(screen.getByText("切到 codex"));
    await screen.findByText("开启转发（Codex）");

    // 切回来，Claude 的转发仍然在——期间没有任何一次 stopForwarding。
    await userEvent.click(screen.getByText("切到 claude"));
    await screen.findByText("结束转发（Claude Code）");
    expect(providersApi.stopForwarding).not.toHaveBeenCalled();
  });
});

describe("LlmGatewaySubscriptionDock 购买套餐", () => {
  it("进购买屏前先对账，已开通的人看得到当前套餐而不是空白", async () => {
    seedLoggedOutOfPlan();
    const fetchSub = vi
      .spyOn(gateway, "fetchGatewaySubscription")
      .mockResolvedValue(serverSaysActive());

    renderDock();
    await userEvent.click(await screen.findByText("购买套餐"));

    // 不刷新的话购买屏的「当前套餐」提示块（条件是 isActive）整块不渲染，
    // 用户看不到已有套餐的线索，一路点下去会开出一张真实订单。
    await waitFor(() => expect(fetchSub).toHaveBeenCalled());
    expect(await screen.findByText("$20")).toBeInTheDocument();
  });

  it("刷新发现邮箱未验证时改道验证屏", async () => {
    seedLoggedOutOfPlan();
    vi.spyOn(gateway, "fetchGatewaySubscription").mockResolvedValue({
      subscription: { active: false },
      user: {
        id: "user_1",
        username: "tester",
        email: "tester@example.com",
        role: "user",
        email_verified: false,
      },
    });

    renderDock();
    await userEvent.click(await screen.findByText("购买套餐"));

    await waitFor(() =>
      expect(toasts.info).toHaveBeenCalledWith("购买前请先验证邮箱"),
    );
  });
});

describe("LlmGatewaySubscriptionDock 登出", () => {
  it("登出时把所有 app 的转发都停掉", async () => {
    seedActivePlan();
    vi.mocked(providersApi.isForwarding).mockResolvedValue(true);
    vi.spyOn(gateway, "revokeGatewayToken").mockResolvedValue(undefined);

    renderDock("claude");
    await userEvent.click(await screen.findByText("登出"));

    // token 已经作废，任何还压着网关 endpoint 的 app 都得还原——正常情况下只有
    // 一个，遍历是防不变量被破坏时的残留。
    await waitFor(() =>
      expect(providersApi.stopForwarding).toHaveBeenCalledWith("claude"),
    );
    expect(providersApi.stopForwarding).toHaveBeenCalledWith("codex");
  });

  it("网络不通时也立刻登出：作废 token 挂住不挡本地", async () => {
    seedActivePlan();
    // 永远不返回的 revoke —— 断网、代理卡死时 fetch 就是这样。
    const revoke = vi
      .spyOn(gateway, "revokeGatewayToken")
      .mockReturnValue(new Promise(() => {}));

    renderDock("claude");
    await userEvent.click(await screen.findByText("登出"));

    await waitFor(() => expect(toasts.success).toHaveBeenCalledWith("已登出"));
    expect(localStorage.getItem(LOGIN_KEY)).toBeNull();
    expect(localStorage.getItem(TOKEN_KEY)).toBeNull();
    expect(await screen.findByText("登录 llm_gateway")).toBeTruthy();
    // 作废仍然发了，只是没等它；带上的是清本地之前拿住的那个 token。
    expect(revoke).toHaveBeenCalledWith(
      expect.objectContaining({ refreshToken: "refresh-token" }),
    );
  });

  it("还原转发失败时照样登出", async () => {
    seedActivePlan();
    vi.spyOn(gateway, "revokeGatewayToken").mockResolvedValue(undefined);
    vi.mocked(providersApi.stopForwarding).mockRejectedValue(
      new Error("config locked"),
    );
    vi.mocked(providersApi.removeManaged).mockRejectedValue(
      new Error("config locked"),
    );

    renderDock("claude");
    await userEvent.click(await screen.findByText("登出"));

    await waitFor(() => expect(toasts.success).toHaveBeenCalledWith("已登出"));
    expect(localStorage.getItem(LOGIN_KEY)).toBeNull();
  });

  it("本地配置步骤卡住时，超时后照样登出", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      seedActivePlan();
      vi.spyOn(gateway, "revokeGatewayToken").mockResolvedValue(undefined);
      vi.mocked(providersApi.stopForwarding).mockReturnValue(
        new Promise(() => {}),
      );

      renderDock("claude");
      await userEvent.click(await screen.findByText("登出"));
      await vi.advanceTimersByTimeAsync(10_000);

      await waitFor(() =>
        expect(toasts.success).toHaveBeenCalledWith("已登出"),
      );
      expect(localStorage.getItem(LOGIN_KEY)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("连点登出只登出一次", async () => {
    seedActivePlan();
    const revoke = vi
      .spyOn(gateway, "revokeGatewayToken")
      .mockResolvedValue(undefined);
    let release: () => void = () => {};
    vi.mocked(providersApi.stopForwarding).mockReturnValue(
      new Promise<never>((resolve) => {
        release = () => resolve(undefined as never);
      }),
    );

    renderDock("claude");
    const button = await screen.findByText("登出");
    await userEvent.click(button);
    await userEvent.click(button);
    await userEvent.click(button);
    release();

    await waitFor(() => expect(toasts.success).toHaveBeenCalledWith("已登出"));
    expect(toasts.success).toHaveBeenCalledTimes(1);
    expect(revoke).toHaveBeenCalledTimes(1);
  });
});

// 套餐可以叠加，一个用户同时可能有好几个在跑，还可能有一个排队等生效。
// 这些 case 盯的是两件用户会付错钱的事：账户页要看得出手里有几个套餐，
// 下单时「换档还是买加量包」的意图必须真的传到服务端。
describe("LlmGatewaySubscriptionDock 套餐叠加", () => {
  /** 已登录，服务端说手里有两个生效套餐 + 一个待生效。 */
  function seedStackedPlans() {
    seedLoggedOutOfPlan();
    const login = JSON.parse(localStorage.getItem(LOGIN_KEY)!);
    login.subscription = {
      active: true,
      tier: "pro",
      usage_micros_per_5h: 110_000_000,
      usage_micros_per_week: 550_000_000,
      valid_until: "2099-01-01T00:00:00Z",
      plans: [
        {
          grant_id: "g_week",
          tier: "custom",
          label: "专属额度",
          usage_micros_per_5h: 10_000_000,
          usage_micros_per_week: 50_000_000,
          valid_from: "2026-07-01T00:00:00Z",
          valid_until: "2026-07-08T00:00:00Z",
        },
        {
          grant_id: "g_pro",
          tier: "pro",
          label: "$100",
          description: "5× Starter 用量",
          usage_micros_per_5h: 100_000_000,
          usage_micros_per_week: 500_000_000,
          valid_from: "2026-07-01T00:00:00Z",
          valid_until: "2026-07-31T00:00:00Z",
        },
        {
          grant_id: "g_queued",
          tier: "pro",
          label: "$100",
          description: "5× Starter 用量",
          pending_text:
            "到期后自动切换到 $100 · 5× Starter 用量（生效于 {valid_from}）",
          usage_micros_per_5h: 100_000_000,
          usage_micros_per_week: 500_000_000,
          valid_from: "2026-07-31T00:00:00Z",
          valid_until: "2026-08-30T00:00:00Z",
          pending: true,
        },
      ],
    };
    localStorage.setItem(LOGIN_KEY, JSON.stringify(login));
  }

  it("账户页逐个列出持有的套餐，并说明排队中的那个何时切换", async () => {
    seedStackedPlans();
    renderDock();

    // 老服务端不返回 role，所有套餐都落在「我的套餐」块里。
    expect(await screen.findByText("我的套餐")).toBeTruthy();
    // 档位名和描述都是服务端写的。专属额度没有描述（服务端给空），不补一句。
    expect(screen.getByText("专属额度")).toBeTruthy();
    expect(screen.getAllByText("5× Starter 用量").length).toBe(1);
    // 排队中的那个要说清换的是哪一档、什么时候换，否则用户以为额度已经到账了。
    expect(screen.getByText(/到期后自动切换到 \$100/)).toBeTruthy();
  });

  it("描述和排队那句原样来自服务端，日期按本地时区填", async () => {
    // business 从 20× 改成了 10×：改之前买的那张到期前仍是 20×，再买一期是
    // 排队、新的那期 10×。这些都是服务端按 grant 自己的额度写进 description /
    // pending_text 的，客户端只照着显示 —— 倍数规则再改也不用发版。
    seedLoggedOutOfPlan();
    const login = JSON.parse(localStorage.getItem(LOGIN_KEY)!);
    login.subscription = {
      active: true,
      tier: "business",
      valid_until: "2099-01-01T00:00:00Z",
      usage_text: "总用量 20× Starter（服务端写的）",
      plans: [
        {
          grant_id: "g_old_biz",
          tier: "business",
          label: "$200",
          description: "20× Starter 用量",
          usage_micros_per_5h: 400_000_000,
          usage_micros_per_week: 2_000_000_000,
          valid_from: "2026-07-01T00:00:00Z",
          valid_until: "2026-07-31T00:00:00Z",
        },
        {
          grant_id: "g_new_biz",
          tier: "business",
          label: "$200",
          description: "10× Starter 用量",
          pending_text:
            "Claude 到期后自动切换到 $200 · 10× Starter 用量（生效于 {valid_from}）",
          usage_micros_per_5h: 200_000_000,
          usage_micros_per_week: 1_000_000_000,
          valid_from: "2026-07-31T00:00:00Z",
          valid_until: "2026-08-30T00:00:00Z",
          pending: true,
        },
      ],
    };
    localStorage.setItem(LOGIN_KEY, JSON.stringify(login));
    renderDock();

    expect(await screen.findByText("20× Starter 用量")).toBeTruthy();
    expect(
      screen.getByText(
        `Claude 到期后自动切换到 $200 · 10× Starter 用量（生效于 ${formatPlanDate("2026-07-31T00:00:00Z")}）`,
      ),
    ).toBeTruthy();
    expect(screen.getByText("总用量 20× Starter（服务端写的）")).toBeTruthy();
  });

  it("换档路径下单不带 as_extra", async () => {
    seedStackedPlans();
    vi.spyOn(gateway, "fetchGatewaySubscription").mockResolvedValue(
      serverSaysActive(),
    );
    const createOrder = vi.spyOn(gateway, "createPlanOrder").mockResolvedValue({
      order_id: "pay_1",
      code_url: "weixin://wxpay/bizpayurl?pr=test",
      plan_id: "pro",
      period: "1m",
      duration_days: 30,
      months: 1,
      amount_credits: 100_000_000,
      amount_cents: 72000,
      exchange_rate: 7.2,
      currency: "CNY",
    } as Awaited<ReturnType<typeof gateway.createPlanOrder>>);

    renderDock();
    await userEvent.click(await screen.findByText("购买套餐"));
    // 有生效套餐时先问意图，默认停在订阅那一格——粘住上一次选的加量包会让
    // 来换档的人不看提示就买错东西。
    expect(await screen.findByText("选择套餐 · 微信支付")).toBeTruthy();
    await userEvent.click(await screen.findByText("$100"));
    mockQuote({ action: "upgrade_now" });
    await userEvent.click(await screen.findByText(/^下一步/));
    await userEvent.click(await screen.findByText(/^微信支付/));

    await waitFor(() => expect(createOrder).toHaveBeenCalled());
    // 排队与否不再由客户端选，服务端按档位高低判定（quote 的 action）。
    expect(createOrder.mock.calls[0][4]).toBe(false);
  });

  it("没有生效套餐时照样问意图，加量包入口也在", async () => {
    seedLoggedOutOfPlan();
    vi.spyOn(gateway, "fetchGatewaySubscription").mockResolvedValue({
      subscription: { active: false },
      user: {
        id: "user_1",
        username: "tester",
        email: "tester@example.com",
        role: "user" as const,
        email_verified: true,
      },
    });
    const createOrder = vi.spyOn(gateway, "createPlanOrder").mockResolvedValue({
      order_id: "pay_1",
      code_url: "weixin://wxpay/bizpayurl?pr=test",
      plan_id: "pro",
      period: "1m",
      duration_days: 30,
      months: 1,
      amount_credits: 100_000_000,
      amount_cents: 72000,
      exchange_rate: 7.2,
      currency: "CNY",
    } as Awaited<ReturnType<typeof gateway.createPlanOrder>>);

    renderDock();
    await userEvent.click(await screen.findByText("购买套餐"));

    // 加量包不再需要底下垫一个套餐，所以首购用户也有真选择 —— 被赠送额度的
    // 用户尤其如此：赠送的是 extra 角色，他们有量可用却一个档位都没有，不问
    // 的话这条路径在 UI 上根本走不到。
    expect(await screen.findByText("选择套餐 · 微信支付")).toBeTruthy();
    expect(screen.getByText("购买加量包")).toBeTruthy();
    // 卡片上说「订阅」还是「更换 / 续费」由服务端按厂商写（见「按厂商购买」）。
    // 这份目录不列厂商（老服务端），没有那句话，客户端也不自己编一句「更换」。
    expect(screen.queryByText("更换 / 续费套餐")).toBeNull();
    await userEvent.click(await screen.findByText("$100"));
    mockQuote();
    await userEvent.click(await screen.findByText(/^下一步/));
    await userEvent.click(await screen.findByText(/^微信支付/));
    await waitFor(() => expect(createOrder).toHaveBeenCalled());
    expect(createOrder.mock.calls[0][4]).toBe(false);
  });

  it("选加量包意图后按单位数 + 周期下单，带上 as_extra", async () => {
    seedStackedPlans();
    vi.spyOn(gateway, "fetchGatewaySubscription").mockResolvedValue(
      serverSaysActive(),
    );
    const createOrder = vi.spyOn(gateway, "createPlanOrder").mockResolvedValue({
      order_id: "pay_2",
      code_url: "weixin://wxpay/bizpayurl?pr=extra",
      plan_id: "custom",
      period: "1m",
      duration_days: 30,
      months: 1,
      amount_credits: 40_000_000,
      amount_cents: 28800,
      exchange_rate: 7.2,
      currency: "CNY",
    } as Awaited<ReturnType<typeof gateway.createPlanOrder>>);

    renderDock();
    await userEvent.click(await screen.findByText("购买套餐"));
    await userEvent.click(await screen.findByText("购买加量包"));

    // 加量包没有档位卡片，只有两个输入：买几个单位、买多久。
    expect(screen.queryByText("选择套餐 · 微信支付")).toBeNull();
    const units = await screen.findByRole("spinbutton");
    await userEvent.clear(units);
    await userEvent.type(units, "2");
    const quote = mockQuote({
      action: "extra",
      amount_due_micros: 40_000_000,
      target_tier: "extra",
    });
    await userEvent.click(await screen.findByText(/^下一步/));
    await waitFor(() => expect(quote).toHaveBeenCalled());
    // 报价也要带 as_extra，否则服务端按换档算钱，结账页上的四个数字全是错的。
    expect(quote.mock.calls[0][3]).toBe(true);
    await userEvent.click(await screen.findByText(/^微信支付/));

    await waitFor(() => expect(createOrder).toHaveBeenCalled());
    const [planId, period, sentUnits, , asExtra] = createOrder.mock.calls[0];
    // 加量包打的是 /v1/plans/extra/orders。历史上这里写的是 "custom",
    // 服务端靠 as_extra 覆盖才没出事 —— 那个绕道已经拆掉。
    expect(planId).toBe("extra");
    expect(period).toBe("1m");
    // 只发单位数，不发金额：$20 × 2 这一步是服务端的事。
    expect(sentUnits).toBe(2);
    // 漏掉 as_extra 的话服务端会把这一单当成换档，直接顶掉现有套餐。
    expect(asExtra).toBe(true);
  });

  // 加量包页是「不显示额度金额」这条规则最后一个漏网的渲染点：档位卡片、
  // 周期页、账户页都改完之后，它还在印 `5 小时 $40 · 每周 $200`。没有断言
  // 钉住的话，下次有人想「这里给个具体数更清楚」就又回去了。
  it("加量包页只说倍数，不印 5h/周的美元额度", async () => {
    seedStackedPlans();
    vi.spyOn(gateway, "fetchGatewaySubscription").mockResolvedValue(
      serverSaysActive(),
    );
    const createOrder = vi.spyOn(gateway, "createPlanOrder").mockResolvedValue({
      order_id: "pay_3",
      code_url: "weixin://wxpay/bizpayurl?pr=extra",
      plan_id: "extra",
      period: "1m",
      duration_days: 30,
      months: 1,
      amount_credits: 40_000_000,
      amount_cents: 28800,
      exchange_rate: 7.2,
      currency: "CNY",
    } as Awaited<ReturnType<typeof gateway.createPlanOrder>>);

    renderDock();
    await userEvent.click(await screen.findByText("购买套餐"));
    await userEvent.click(await screen.findByText("购买加量包"));
    const units = await screen.findByRole("spinbutton");
    await userEvent.clear(units);
    await userEvent.type(units, "2");

    expect(await screen.findByText(/2 单位 = 2× Starter 的用量/)).toBeTruthy();
    // `单位数（1 单位 = $20/月）` 那行是**价格**，必须留着；被禁的是把价格
    // 换算成 5h / 每周的额度金额。所以只查这两个窗口名旁边的美元数。
    expect(document.body.textContent).not.toMatch(/5 小时 \$/);
    expect(document.body.textContent).not.toMatch(/每周 \$/);

    mockQuote({
      action: "extra",
      amount_due_micros: 40_000_000,
      target_tier: "extra",
    });
    await userEvent.click(await screen.findByText(/^下一步/));
    await userEvent.click(await screen.findByText(/^微信支付/));
    await waitFor(() => expect(createOrder).toHaveBeenCalled());

    // 扫码页按单位数报数，不是按自报金额。自选档删掉之后 `自选 $X` 那个
    // 分支已经不可达（priceUSD 只在 asExtra 时才有值），这里钉住它别复活。
    expect(await screen.findByText(/加量包 2 单位/)).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/自选 \$/);
  });

  it("单位数非法时不让下单", async () => {
    seedStackedPlans();
    vi.spyOn(gateway, "fetchGatewaySubscription").mockResolvedValue(
      serverSaysActive(),
    );
    const createOrder = vi.spyOn(gateway, "createPlanOrder");

    renderDock();
    await userEvent.click(await screen.findByText("购买套餐"));
    await userEvent.click(await screen.findByText("购买加量包"));
    const units = await screen.findByRole("spinbutton");
    await userEvent.clear(units);
    await userEvent.type(units, "0");

    expect(await screen.findByText(/请输入 1–99 的整数/)).toBeTruthy();
    // 只断言按钮置灰，不去点它：点击会先让输入框失焦，失焦把 0 吸附成 1，
    // 那就是另一个（合法的）单位数了。
    expect(screen.getByText(/^下一步/).closest("button")).toBeDisabled();
    expect(createOrder).not.toHaveBeenCalled();
  });
});

// 结账页。金额抵扣模式下升档**不延长到期日**，而是按新买的时长重算——
// 用户看到到期日从 300 天后变成 30 天后一定会炸，唯一的解法是付款前把
// 抵扣额/新到期日/剩余余额/实付四个数字同时摆出来。
describe("LlmGatewaySubscriptionDock 换档结账页", () => {
  /** 走到结账页：有生效套餐 → 选 $200 档 → 下一步。 */
  async function openCheckout(patch: Partial<gateway.GatewayPlanQuote>) {
    seedActivePlan();
    vi.spyOn(gateway, "fetchGatewaySubscription").mockResolvedValue(
      serverSaysActive(),
    );
    const quote = mockQuote(patch);
    renderDock();
    await userEvent.click(await screen.findByText("购买套餐"));
    await userEvent.click(await screen.findByText("$200"));
    await userEvent.click(await screen.findByText(/^下一步/));
    await waitFor(() => expect(quote).toHaveBeenCalled());
    return quote;
  }

  it("Pro 剩 300 天升 Business 月付：新到期日、抵扣额、余额同屏可见", async () => {
    // 本 epic 的核心用例。旧套餐剩的 300 天折成 $666.67 余额，抵扣掉
    // $200 的月费后还剩 $466.67，新到期日是 30 天后而不是 300 天后。
    await openCheckout({
      action: "upgrade_now",
      credit_applied_micros: 200_000_000,
      amount_due_micros: 0,
      amount_cents: 0,
      new_valid_until: "2026-09-01T12:00:00Z",
      resulting_balance_micros: 466_670_000,
      current_tier: "pro",
      target_tier: "business",
    });

    // 到期日必须显示在同一屏上——只说「已抵扣」而不说到期日变了，
    // 用户会在下个月发现套餐没了才反应过来。
    expect(await screen.findByText("2026/9/1")).toBeTruthy();
    expect(screen.getByText("-$200")).toBeTruthy();
    expect(screen.getByText("$466.67")).toBeTruthy();
    expect(screen.getByText(/余额自动用于后续购买/)).toBeTruthy();
    expect(screen.getByText(/立即升级到 \$200/)).toBeTruthy();
    // 抵扣够了就没有微信单可下，按钮不能写「微信支付 $0」。
    expect(screen.getByText(/确认（余额已够，无需付款）/)).toBeTruthy();
  });

  it("主文案原样来自服务端，日期占位符取同一份报价的字段按本地时区填", async () => {
    // 排队什么时候切换、抵扣了多少、同一档为什么排队……这些说法都是服务端按
    // 规则写进 headline 的，客户端不再自己拼。日期只填占位符：生效日取报价的
    // new_valid_from，而不是当前档的到期日（两者可以差一整个周期）。
    await openCheckout({
      action: "queue",
      amount_due_micros: 20_000_000,
      // 当前生效档 2099-01-01 到期（serverSaysActive），但队尾在一个月后。
      new_valid_from: "2099-02-01T00:00:00Z",
      new_valid_until: "2099-03-01T00:00:00Z",
      current_tier: "pro",
      target_tier: "starter",
      headline:
        "服务端说：{new_valid_from} 换成 $20，用到 {new_valid_until}，{unknown} 原样留着",
    });

    // 日期用同一个格式化函数算，免得把测试钉死在某个时区上。
    const from = formatPlanDate("2099-02-01T00:00:00Z");
    const until = formatPlanDate("2099-03-01T00:00:00Z");
    expect(
      await screen.findByText(
        `服务端说：${from} 换成 $20，用到 ${until}，{unknown} 原样留着`,
      ),
    ).toBeTruthy();
  });

  it("服务端要求二次确认时先弹窗，提示和弹窗的字都是服务端给的", async () => {
    const createOrder = vi.spyOn(gateway, "createPlanOrder");
    await openCheckout({
      action: "queue",
      credit_applied_micros: 0,
      amount_due_micros: 20_000_000,
      new_valid_from: "2099-01-01T00:00:00Z",
      new_valid_until: "2099-02-01T00:00:00Z",
      resulting_balance_micros: 0,
      current_tier: "pro",
      target_tier: "starter",
      notice: "服务端的风险提示：钱不退现金，改主意时折抵",
      confirm_title: "服务端的确认标题？",
      confirm_message: "服务端的确认正文：{new_valid_from} 起切换",
    });

    // 钱是真要付出去的，一行小字挡不住误操作 —— 但说什么由服务端定。
    expect(
      await screen.findByText("服务端的风险提示：钱不退现金，改主意时折抵"),
    ).toBeTruthy();

    await userEvent.click(screen.getByText(/^微信支付/));
    expect(await screen.findByText("服务端的确认标题？")).toBeTruthy();
    expect(
      screen.getByText(
        `服务端的确认正文：${formatPlanDate("2099-01-01T00:00:00Z")} 起切换`,
      ),
    ).toBeTruthy();

    await userEvent.click(screen.getByText("再想想"));
    expect(createOrder).not.toHaveBeenCalled();
  });

  it("queue 确认后才下单", async () => {
    const createOrder = vi.spyOn(gateway, "createPlanOrder").mockResolvedValue({
      order_id: "pay_q",
      code_url: "weixin://wxpay/bizpayurl?pr=q",
      plan_id: "business",
      period: "1m",
      duration_days: 30,
      months: 1,
      amount_credits: 20_000_000,
      amount_cents: 14400,
      exchange_rate: 7.2,
      currency: "CNY",
    } as Awaited<ReturnType<typeof gateway.createPlanOrder>>);
    await openCheckout({
      action: "queue",
      amount_due_micros: 20_000_000,
      target_tier: "starter",
    });

    await userEvent.click(await screen.findByText(/^微信支付/));
    await userEvent.click(await screen.findByText("确认切换"));
    await waitFor(() => expect(createOrder).toHaveBeenCalled());
  });

  it("服务端没给 notice / confirm_title 时不提示风险、不弹确认", async () => {
    const createOrder = vi.spyOn(gateway, "createPlanOrder").mockResolvedValue({
      order_id: "pay_a",
      code_url: "weixin://wxpay/bizpayurl?pr=a",
      plan_id: "business",
      period: "1m",
      duration_days: 30,
      months: 1,
      amount_credits: 200_000_000,
      amount_cents: 144000,
      exchange_rate: 7.2,
      currency: "CNY",
    } as Awaited<ReturnType<typeof gateway.createPlanOrder>>);
    await openCheckout({ action: "activate_now", target_tier: "business" });
    expect(await screen.findByText(/立即生效：\$200/)).toBeTruthy();
    // 那条不退款的警告和二次确认要不要出现，看的是服务端给没给，不是 action。
    expect(screen.queryByText(/此操作不退款/)).toBeNull();
    await userEvent.click(screen.getByText(/^微信支付/));
    await waitFor(() => expect(createOrder).toHaveBeenCalled());
    expect(screen.queryByText("确认切换")).toBeNull();
  });

  it("报价失败不放行付款", async () => {
    seedActivePlan();
    vi.spyOn(gateway, "fetchGatewaySubscription").mockResolvedValue(
      serverSaysActive(),
    );
    const quote = vi
      .spyOn(gateway, "fetchPlanQuote")
      .mockRejectedValue(new Error("网络开小差了"));
    const createOrder = vi.spyOn(gateway, "createPlanOrder");

    renderDock();
    await userEvent.click(await screen.findByText("购买套餐"));
    await userEvent.click(await screen.findByText("$200"));
    await userEvent.click(await screen.findByText(/^下一步/));
    await waitFor(() => expect(quote).toHaveBeenCalled());

    // 没有报价就意味着客户端不知道点下去会发生什么——可能立即换档，
    // 也可能排队到下个月，而后者不可撤销。
    expect(await screen.findByText("网络开小差了")).toBeTruthy();
    expect(screen.queryByText(/^微信支付 \$/)).toBeNull();
    expect(createOrder).not.toHaveBeenCalled();
  });

  it("老服务端没有 quote 端点时退回旧流程直接下单", async () => {
    seedActivePlan();
    vi.spyOn(gateway, "fetchGatewaySubscription").mockResolvedValue(
      serverSaysActive(),
    );
    vi.spyOn(gateway, "fetchPlanQuote").mockRejectedValue(
      new GatewayApiError(404, "not_found"),
    );
    const createOrder = vi.spyOn(gateway, "createPlanOrder").mockResolvedValue({
      order_id: "pay_old",
      code_url: "weixin://wxpay/bizpayurl?pr=old",
      plan_id: "business",
      period: "1m",
      duration_days: 30,
      months: 1,
      amount_credits: 200_000_000,
      amount_cents: 144000,
      exchange_rate: 7.2,
      currency: "CNY",
    } as Awaited<ReturnType<typeof gateway.createPlanOrder>>);

    renderDock();
    await userEvent.click(await screen.findByText("购买套餐"));
    await userEvent.click(await screen.findByText("$200"));
    await userEvent.click(await screen.findByText(/^下一步/));

    // 老服务端本来也不做换档判定，卡住等报价只会让人买不了东西。
    await waitFor(() => expect(createOrder).toHaveBeenCalled());
    expect(await screen.findByText("微信扫码支付")).toBeTruthy();
  });
});

// 零元单。抵扣额 ≥ 新套餐价时服务端不下微信单（微信最小收款 1 分），响应里
// 没有 code_url。旧流程假定一定有二维码，会渲染一个空码然后无限轮询一个可能
// 根本不存在的订单——这是整个改造里漏了就彻底卡住用户的那条分支。
describe("LlmGatewaySubscriptionDock 零元单", () => {
  async function buyWith(
    order: Record<string, unknown>,
    quotePatch: Partial<gateway.GatewayPlanQuote> = {},
  ) {
    seedActivePlan();
    vi.spyOn(gateway, "fetchGatewaySubscription").mockResolvedValue(
      serverSaysActive(),
    );
    mockQuote({
      action: "upgrade_now",
      credit_applied_micros: 250_000_000,
      amount_due_micros: 0,
      amount_cents: 0,
      new_valid_until: "2026-09-01T12:00:00Z",
      resulting_balance_micros: 50_000_000,
      current_tier: "pro",
      target_tier: "business",
      ...quotePatch,
    });
    const getOrder = vi.spyOn(gateway, "getPaymentOrder");
    const createOrder = vi
      .spyOn(gateway, "createPlanOrder")
      .mockResolvedValue(
        order as unknown as Awaited<ReturnType<typeof gateway.createPlanOrder>>,
      );

    const { container } = renderDock();
    await userEvent.click(await screen.findByText("购买套餐"));
    await userEvent.click(await screen.findByText("$200"));
    await userEvent.click(await screen.findByText(/^下一步/));
    await userEvent.click(
      await screen.findByText(/^(确认（余额已够|微信支付 \$)/),
    );
    await waitFor(() => expect(createOrder).toHaveBeenCalled());
    return { getOrder, container };
  }

  it("响应缺 code_url 时不渲染二维码、不轮询，直接进成功态", async () => {
    // order_id 故意留空：服务端对零元单是否建 payment_orders 记录还没最终定
    // （llm_gateway#192 二选一），客户端只能靠 code_url 分流。
    const { getOrder } = await buyWith({
      plan_id: "business",
      period: "1m",
      duration_days: 30,
      months: 1,
      amount_credits: 0,
      amount_cents: 0,
      exchange_rate: 7.2,
      currency: "CNY",
      action: "upgrade_now",
      new_valid_until: "2026-09-01T12:00:00Z",
      resulting_balance_micros: 50_000_000,
    });

    expect(await screen.findByText("已完成，无需付款")).toBeTruthy();
    expect(screen.queryByText("微信扫码支付")).toBeNull();
    // 用户一分钱没付但套餐确实变了，只说「成功」他会以为没生效。
    expect(screen.getByText(/已用账户余额完成/)).toBeTruthy();
    expect(screen.getByText("2026/9/1")).toBeTruthy();
    expect(screen.getByText("$50")).toBeTruthy();
    // 轮询一个可能不存在的订单会让用户看到一串报错，最后还被告知支付未完成。
    expect(getOrder).not.toHaveBeenCalled();
  });

  it("部分抵扣仍走二维码路径", async () => {
    // 回归断言：0 < amount_due < 套餐价 时服务端照常下微信单，这条路不能
    // 被零元单的分支顺手改掉。
    const { container } = await buyWith(
      {
        order_id: "pay_partial",
        code_url: "weixin://wxpay/bizpayurl?pr=partial",
        plan_id: "business",
        period: "1m",
        duration_days: 30,
        months: 1,
        amount_credits: 50_000_000,
        amount_cents: 36000,
        exchange_rate: 7.2,
        currency: "CNY",
      },
      { amount_due_micros: 50_000_000, amount_cents: 36000 },
    );

    expect(await screen.findByText("微信扫码支付")).toBeTruthy();
    expect(screen.queryByText("已完成，无需付款")).toBeNull();
    // 二维码真的画出来了（轮询是 3 秒一次的 interval，测里等它太慢）。
    expect(container.querySelector("svg[height='168']")).toBeTruthy();
  });

  it("结账金额和二维码金额都取服务端，本地算出来的不作数", async () => {
    // $200 档买 1 个月，本地预览算出来是 $200。服务端说抵扣后只要 $37.5 ——
    // 结账页和二维码页显示的都必须是服务端那个数。本地算法和服务端只要有
    // 一处不一致，用户看到的价格就和实际扣款不同。
    seedActivePlan();
    vi.spyOn(gateway, "fetchGatewaySubscription").mockResolvedValue(
      serverSaysActive(),
    );
    mockQuote({
      action: "upgrade_now",
      credit_applied_micros: 162_500_000,
      amount_due_micros: 37_500_000,
      amount_cents: 27000,
      target_tier: "business",
    });
    const createOrder = vi.spyOn(gateway, "createPlanOrder").mockResolvedValue({
      order_id: "pay_srv",
      code_url: "weixin://wxpay/bizpayurl?pr=srv",
      plan_id: "business",
      period: "1m",
      duration_days: 30,
      months: 1,
      // 服务端最终扣的又比报价少一点（用户在结账页停留期间余额涨了）——
      // 二维码那行也得跟着服务端走，不能拿报价或本地预览凑。
      amount_credits: 30_000_000,
      amount_cents: 21600,
      exchange_rate: 7.2,
      currency: "CNY",
    } as Awaited<ReturnType<typeof gateway.createPlanOrder>>);

    renderDock();
    await userEvent.click(await screen.findByText("购买套餐"));
    await userEvent.click(await screen.findByText("$200"));
    // 选择页那个数字是预览价，明确写成「下一步 · 约 $200」。
    expect(await screen.findByText("下一步 · 约 $200")).toBeTruthy();
    await userEvent.click(screen.getByText("下一步 · 约 $200"));

    // 结账页：服务端报价，不是本地的 $200。
    expect(await screen.findByText(/^微信支付 \$37\.50$/)).toBeTruthy();
    await userEvent.click(screen.getByText(/^微信支付 \$37\.50$/));
    await waitFor(() => expect(createOrder).toHaveBeenCalled());

    // 二维码页：下单响应里的 amount_credits，不是报价也不是本地预览。
    expect(await screen.findByText(/\$30$/)).toBeTruthy();
  });
});

// 加了 grant 角色之后账号屏分两块。平铺的话用户分不清哪张是「我的档位」、
// 哪张是临时补的加量包，点「换档」时不知道会换掉哪一个。
describe("LlmGatewaySubscriptionDock 账号屏分组", () => {
  function seedPlans(plans: unknown[], extra: Record<string, unknown> = {}) {
    seedLoggedOutOfPlan();
    const login = JSON.parse(localStorage.getItem(LOGIN_KEY)!);
    login.subscription = {
      active: true,
      tier: "pro",
      usage_micros_per_5h: 140_000_000,
      usage_micros_per_week: 700_000_000,
      valid_until: "2099-01-01T00:00:00Z",
      plans,
      ...extra,
    };
    localStorage.setItem(LOGIN_KEY, JSON.stringify(login));
  }

  // label / description 是服务端写好的（网关 CONTRACT「Display copy」）。
  const subPlan = {
    grant_id: "g_pro",
    tier: "pro",
    label: "$100",
    description: "5× Starter 用量",
    role: "subscription",
    usage_micros_per_5h: 100_000_000,
    usage_micros_per_week: 500_000_000,
    valid_from: "2026-07-01T00:00:00Z",
    valid_until: "2026-07-31T00:00:00Z",
  };

  it("单订阅无加量包：只渲染「我的套餐」块", async () => {
    seedPlans([subPlan]);
    renderDock();

    expect(await screen.findByText("我的套餐")).toBeTruthy();
    // 大多数用户不会买加量包，不该给他们一个空标题。
    expect(screen.queryByText("额外额度")).toBeNull();
  });

  it("订阅 + 2 个加量包：两块都渲染，加量包按服务端顺序显示", async () => {
    seedPlans([
      subPlan,
      {
        grant_id: "g_x1",
        tier: "extra",
        label: "加量包",
        description: "1× Starter 用量",
        role: "extra",
        usage_micros_per_5h: 20_000_000,
        usage_micros_per_week: 100_000_000,
        valid_from: "2026-07-01T00:00:00Z",
        valid_until: "2026-07-08T00:00:00Z",
      },
      {
        grant_id: "g_x2",
        tier: "extra",
        label: "加量包",
        description: "2× Starter 用量",
        role: "extra",
        usage_micros_per_5h: 40_000_000,
        usage_micros_per_week: 200_000_000,
        valid_from: "2026-07-01T00:00:00Z",
        valid_until: "2026-07-20T00:00:00Z",
      },
    ]);
    renderDock();

    expect(await screen.findByText("我的套餐")).toBeTruthy();
    expect(screen.getByText("额外额度")).toBeTruthy();
    // 服务端已按 valid_until 排好，客户端不重排 —— 那个顺序表达的是
    // 「先扣哪一层」。
    const quotas = screen
      .getAllByText(/× Starter 用量$/)
      .map((el) => el.textContent ?? "");
    expect(quotas).toEqual([
      "5× Starter 用量",
      "1× Starter 用量",
      "2× Starter 用量",
    ]);
  });

  it("有排队中的套餐时显示切换提示行", async () => {
    seedPlans([
      subPlan,
      {
        grant_id: "g_queued",
        tier: "starter",
        label: "$20",
        pending_text: "到期后自动切换到 $20 · Starter（生效于 {valid_from}）",
        role: "subscription",
        usage_micros_per_5h: 20_000_000,
        usage_micros_per_week: 100_000_000,
        valid_from: "2026-07-31T00:00:00Z",
        valid_until: "2026-08-30T00:00:00Z",
        pending: true,
      },
    ]);
    renderDock();

    // 降档是排队生效的，用户必须看得到「换的是哪一档、什么时候换」。
    expect(await screen.findByText(/到期后自动切换到 \$20/)).toBeTruthy();
  });

  // 额外额度的描述有三级回落：admin 写的 title > 加量包的倍数 > 专属额度不写
  // 描述。这条规则在服务端（description 已经是回落后的结果），客户端照着显示：
  // 有就显示，空就不显示，绝不自己从额度推一个出来。
  it("额外额度：名字和描述原样用服务端的，空描述不补", async () => {
    seedPlans([
      subPlan,
      {
        grant_id: "g_gift",
        tier: "custom",
        label: "专属额度",
        description: "新春回馈",
        role: "extra",
        title: "新春回馈",
        usage_micros_per_5h: 37_000_000,
        usage_micros_per_week: 412_000_000,
        valid_from: "2026-07-01T00:00:00Z",
        valid_until: "2026-07-20T00:00:00Z",
      },
      {
        grant_id: "g_gift2",
        tier: "custom",
        label: "专属额度",
        description: "",
        role: "extra",
        usage_micros_per_5h: 37_000_000,
        usage_micros_per_week: 412_000_000,
        valid_from: "2026-07-01T00:00:00Z",
        valid_until: "2026-07-21T00:00:00Z",
      },
      {
        grant_id: "g_x1",
        tier: "extra",
        label: "加量包",
        description: "2× Starter 用量",
        role: "extra",
        usage_micros_per_5h: 40_000_000,
        usage_micros_per_week: 200_000_000,
        valid_from: "2026-07-01T00:00:00Z",
        valid_until: "2026-07-22T00:00:00Z",
      },
    ]);
    renderDock();

    expect(await screen.findByText("新春回馈")).toBeTruthy();
    expect(screen.getAllByText("专属额度").length).toBe(2);
    expect(screen.getByText("2× Starter 用量")).toBeTruthy();
    // 礼物的额度绝不能泄露成金额，也不能被客户端换算成一个倍数。
    expect(screen.queryByText(/\$37/)).toBeNull();
    expect(screen.queryByText(/1\.85×/)).toBeNull();
  });

  it("顶部额度上限仍是总和，并标明含加量包", async () => {
    seedPlans(
      [
        subPlan,
        {
          grant_id: "g_x1",
          tier: "extra",
          label: "加量包",
          description: "2× Starter 用量",
          role: "extra",
          usage_micros_per_5h: 40_000_000,
          usage_micros_per_week: 200_000_000,
          valid_from: "2026-07-01T00:00:00Z",
          valid_until: "2026-07-20T00:00:00Z",
        },
      ],
      // 总和那句由服务端写：只显示订阅层自己的 5× 是错的，实际卡用户的是
      // 7× 这个总和。
      { usage_text: "总用量 7× Starter（含额外额度）" },
    );
    renderDock();

    expect(
      await screen.findByText(/总用量 7× Starter（含额外额度）/),
    ).toBeTruthy();
  });

  it("订阅已过期但仍有加量包：加量包正常显示，且还能再买一个", async () => {
    // 曾经要求必须有生效的订阅层才能买加量包，入口在这里置灰。那个前置已经
    // 取消：定价上加量包从来不比整档划算（1 单位 = $20，与 starter 同价同额度，
    // 且不吃周期折扣），门槛没有保护任何东西；而它真正挡住的是**被赠送额度的
    // 用户** —— 赠送的是 extra 角色，他们手上有量却没有订阅层。
    seedPlans([
      {
        grant_id: "g_x1",
        tier: "extra",
        label: "加量包",
        description: "2× Starter 用量",
        role: "extra",
        usage_micros_per_5h: 40_000_000,
        usage_micros_per_week: 200_000_000,
        valid_from: "2026-07-01T00:00:00Z",
        valid_until: "2026-07-20T00:00:00Z",
      },
    ]);
    renderDock();

    // 已买的加量包继续供额度到它自己的到期日 —— 不隐藏、不标失效。
    expect(await screen.findByText("额外额度")).toBeTruthy();
    expect(screen.getByText("2× Starter 用量")).toBeTruthy();
    // 入口可用，且不再挂着那句解释为什么不能买的小字。
    expect(screen.getByText("再买一个")).toBeEnabled();
    expect(screen.queryByText(/需要有生效的套餐才能购买加量包/)).toBeNull();
  });

  it("老服务端（无 role）：所有套餐落在「我的套餐」块，不崩不空白", async () => {
    const { role: _dropped, ...legacy } = subPlan;
    seedPlans([
      legacy,
      {
        ...legacy,
        grant_id: "g_starter",
        tier: "starter",
        label: "$20",
        description: "Starter · 适合大部分普通用户",
        usage_micros_per_5h: 20_000_000,
        usage_micros_per_week: 100_000_000,
      },
    ]);
    renderDock();

    expect(await screen.findByText("我的套餐")).toBeTruthy();
    expect(screen.getByText("5× Starter 用量")).toBeTruthy();
    expect(screen.getByText("Starter · 适合大部分普通用户")).toBeTruthy();
    // 空的额外额度块比平铺更糟：它在暗示用户少了点什么。
    expect(screen.queryByText("额外额度")).toBeNull();
  });
});

// 兑换码是发给特定用户的，只能用一次。这些 case 盯两件事：兑换成功后要
// 立刻反映到账户页，以及三种失败必须给出各自的原因 —— 尤其「不属于当前
// 账号」，笼统说「无效」会让有多个账号的人反复重试同一个正确的码。
describe("LlmGatewaySubscriptionDock 兑换码", () => {
  async function openRedeemScreen() {
    renderDock();
    await userEvent.click(await screen.findByText("使用兑换码"));
    return screen.findByPlaceholderText("ABCDE-FGHJK");
  }

  it("兑换成功后刷新订阅并回到账户页", async () => {
    seedActivePlan();
    const redeem = vi.spyOn(gateway, "redeemPromoCode").mockResolvedValue({
      subscription: { active: true, tier: "pro" },
    });
    const refresh = vi
      .spyOn(gateway, "fetchGatewaySubscription")
      .mockResolvedValue(serverSaysActive());

    const input = await openRedeemScreen();
    await userEvent.type(input, "ABCDE-FGHJK");
    await userEvent.click(screen.getByRole("button", { name: "兑换" }));

    await waitFor(() => expect(redeem).toHaveBeenCalledWith("ABCDE-FGHJK"));
    // 兑换出来的套餐必须立刻可见，否则用户以为没生效又去点一次。
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    await waitFor(() =>
      expect(toasts.success).toHaveBeenCalledWith("兑换成功，套餐已开通"),
    );
  });

  // 重置码改的是用量不是套餐：提示要说清重置了什么，并且主动重拉用量，
  // 让进度条立刻归零 —— 用户正是因为额度满了才来兑换的。
  it.each([
    ["reset_5h", "兑换成功，5 小时额度已重置"],
    ["reset_week", "兑换成功，本周额度和 5 小时额度已重置"],
  ] as const)("重置码 %s 提示重置范围并重拉用量", async (reset, message) => {
    seedActivePlan();
    vi.spyOn(gateway, "redeemPromoCode").mockResolvedValue({
      subscription: { active: true, tier: "pro" },
      reset,
    });
    vi.spyOn(gateway, "fetchGatewaySubscription").mockResolvedValue(
      serverSaysActive(),
    );
    const usage = vi.spyOn(gateway, "fetchGatewayUsage");

    const input = await openRedeemScreen();
    const callsBefore = usage.mock.calls.length;
    await userEvent.type(input, "ABCDE-FGHJK");
    await userEvent.click(screen.getByRole("button", { name: "兑换" }));

    await waitFor(() => expect(toasts.success).toHaveBeenCalledWith(message));
    expect(usage.mock.calls.length).toBeGreaterThan(callsBefore);
  });

  it("输入自动转大写，用户不必自己切键盘", async () => {
    seedActivePlan();
    const input = (await openRedeemScreen()) as HTMLInputElement;
    await userEvent.type(input, "abcde-fghjk");
    expect(input.value).toBe("ABCDE-FGHJK");
  });

  it.each([
    ["promo_code_not_found", "兑换码无效"],
    ["promo_code_not_yours", "此兑换码不属于当前账号"],
    ["promo_code_already_redeemed", "此兑换码已被使用"],
    ["promo_code_expired", "此兑换码已过期"],
  ])("错误码 %s 给出对应提示", async (code, message) => {
    seedActivePlan();
    const status: Record<string, number> = {
      promo_code_not_found: 404,
      promo_code_already_redeemed: 409,
      promo_code_expired: 410,
    };
    vi.spyOn(gateway, "redeemPromoCode").mockRejectedValue(
      new GatewayApiError(status[code] ?? 403, code),
    );

    const input = await openRedeemScreen();
    await userEvent.type(input, "ABCDE-FGHJK");
    await userEvent.click(screen.getByRole("button", { name: "兑换" }));

    await waitFor(() => expect(toasts.error).toHaveBeenCalledWith(message));
  });

  it("空输入时兑换按钮不可点", async () => {
    seedActivePlan();
    await openRedeemScreen();
    expect(screen.getByRole("button", { name: "兑换" })).toBeDisabled();
  });
});

// 新旧版本错配。fwai_app 的发布版本和网关分开部署，线上同时存在多个客户端
// 版本。这些 case 测的是「不崩、不卡死、不出现空块」，不是体验好坏。
describe("LlmGatewaySubscriptionDock 新端连老网关", () => {
  /** 老网关：没有 quote 端点，也不返回 grant 的 role。 */
  function seedOldGateway() {
    seedLoggedOutOfPlan();
    const login = JSON.parse(localStorage.getItem(LOGIN_KEY)!);
    login.subscription = {
      active: true,
      tier: "pro",
      usage_micros_per_5h: 100_000_000,
      usage_micros_per_week: 500_000_000,
      valid_until: "2099-01-01T00:00:00Z",
      plans: [
        {
          grant_id: "g_pro",
          tier: "pro",
          usage_micros_per_5h: 100_000_000,
          usage_micros_per_week: 500_000_000,
          valid_from: "2026-07-01T00:00:00Z",
          valid_until: "2099-01-01T00:00:00Z",
        },
      ],
    };
    localStorage.setItem(LOGIN_KEY, JSON.stringify(login));
    vi.spyOn(gateway, "fetchGatewaySubscription").mockResolvedValue(
      serverSaysActive(),
    );
    return vi
      .spyOn(gateway, "fetchPlanQuote")
      .mockRejectedValue(new GatewayApiError(404, "not_found"));
  }

  it("role 缺失时所有套餐落在「我的套餐」，不渲染空的加量包块", async () => {
    seedOldGateway();
    renderDock();

    expect(await screen.findByText("我的套餐")).toBeTruthy();
    // 老网关不发 description，客户端不自己从额度推一句「5×」出来。
    expect(screen.queryByText("5× Starter 用量")).toBeNull();
    // 空标题比没有标题更让人困惑：用户会以为额外额度没加载出来。
    expect(screen.queryByText("额外额度")).toBeNull();
  });

  it("404 之后换档 UI 全部收起，购买流程仍可用", async () => {
    seedOldGateway();
    const createOrder = vi.spyOn(gateway, "createPlanOrder").mockResolvedValue({
      order_id: "pay_old",
      code_url: "weixin://wxpay/bizpayurl?pr=old",
      plan_id: "pro",
      period: "1m",
      duration_days: 30,
      months: 1,
      amount_credits: 100_000_000,
      amount_cents: 72000,
      exchange_rate: 7.2,
      currency: "CNY",
    } as Awaited<ReturnType<typeof gateway.createPlanOrder>>);

    renderDock();
    await userEvent.click(await screen.findByText("购买套餐"));
    await userEvent.click(await screen.findByText("$100"));
    await userEvent.click(await screen.findByText(/^下一步/));

    // 探测是惰性的：第一次拉报价拿到 404 才知道，那一次直接退回旧流程下单。
    await waitFor(() => expect(createOrder).toHaveBeenCalled());
    expect(await screen.findByText("微信扫码支付")).toBeTruthy();
    expect(screen.queryByText("确认订单")).toBeNull();

    // 知道之后就不再问意图了——老网关不认 as_extra，选加量包只会买到一份
    // 并行叠加的普通套餐。
    await userEvent.click(await screen.findByText("取消"));
    await userEvent.click(await screen.findByText("返回"));
    await userEvent.click(await screen.findByText("购买套餐"));
    expect(await screen.findByText("选择套餐 · 微信支付")).toBeTruthy();
    expect(screen.queryByText("购买加量包")).toBeNull();
    expect(screen.queryByText("换档")).toBeNull();
  });
});

// 四种 action 的结账页文案。选错分支意味着用户对「点下去会发生什么」的预期
// 是错的——尤其 queue 那条：钱要等下个周期才买到东西。
describe("LlmGatewaySubscriptionDock 四种 action 的文案", () => {
  async function checkoutWith(patch: Partial<gateway.GatewayPlanQuote>) {
    seedActivePlan();
    vi.spyOn(gateway, "fetchGatewaySubscription").mockResolvedValue(
      serverSaysActive(),
    );
    mockQuote(patch);
    renderDock();
    await userEvent.click(await screen.findByText("购买套餐"));
    await userEvent.click(await screen.findByText("$200"));
    await userEvent.click(await screen.findByText(/^下一步/));
  }

  it.each([
    ["upgrade_now", /立即升级到 \$200/],
    ["queue", /自动切换到 \$200/],
    ["activate_now", /立即生效：\$200/],
  ] as const)("%s 的主文案", async (action, pattern) => {
    await checkoutWith({ action, target_tier: "business" });
    expect(await screen.findByText(pattern)).toBeTruthy();
    // 结算后的状态两行任何一种 action 下都得在。两笔抵扣不在这里断言：这个
    // 桩的两笔都是 0，而零抵扣的正确呈现是整行不出现（见下面两个用例）。
    expect(screen.getByText("剩余余额")).toBeTruthy();
    expect(screen.getByText("实付")).toBeTruthy();
    expect(screen.queryByText("套餐折抵")).toBeNull();
    expect(screen.queryByText("余额抵扣")).toBeNull();
  });

  it("套餐折抵与余额抵扣分两行，各自记各自的钱", async () => {
    // 这两个数字必须分开显示，服务端分成两个字段发就是为了这个。合在一行的
    // 后果是双向的：升档时几百刀的套餐折抵会被贴上「余额」的标签，用户以为
    // 账户里有这么多钱；而真正花掉的余额一行都没有，用户看着余额变少却在页面
    // 上找不到任何解释 —— 后者是实测中真踩到的（business 生效时排 $20 降档，
    // 折抵 $0、余额花掉 $16.67，页面上只有一行「余额抵扣 -$0」）。
    await checkoutWith({
      action: "queue",
      target_tier: "starter",
      credit_applied_micros: 20_000_000,
      balance_applied_micros: 16_660_000,
      amount_due_micros: 3_340_000,
      resulting_balance_micros: 0,
    });

    expect(await screen.findByText("套餐折抵")).toBeTruthy();
    expect(screen.getByText("-$20")).toBeTruthy();
    expect(screen.getByText("余额抵扣")).toBeTruthy();
    expect(screen.getByText("-$16.66")).toBeTruthy();
  });

  it("只花了余额、没有套餐折抵时不渲染折抵行", async () => {
    // 绝大多数「账户里有余额的普通购买」是这条路径。写「套餐折抵 -$0」既没有
    // 信息又会让人以为有什么东西被折算掉了。
    await checkoutWith({
      action: "queue",
      target_tier: "starter",
      credit_applied_micros: 0,
      balance_applied_micros: 16_660_000,
      amount_due_micros: 3_340_000,
    });

    expect(await screen.findByText("余额抵扣")).toBeTruthy();
    expect(screen.queryByText("套餐折抵")).toBeNull();
  });

  it("老服务端不发 balance_applied_micros 时不渲染余额抵扣行", async () => {
    // 这个字段是可选的。undefined 必须读成「没花余额」，而不是渲染成 NaN 或
    // 者 -$0 —— 老网关下这一行永远不该出现。
    await checkoutWith({
      action: "upgrade_now",
      target_tier: "business",
      credit_applied_micros: 50_000_000,
      balance_applied_micros: undefined,
    });

    expect(await screen.findByText("套餐折抵")).toBeTruthy();
    expect(screen.queryByText("余额抵扣")).toBeNull();
  });

  it("邀请码注册的首单优惠单独一行", async () => {
    await checkoutWith({
      action: "activate_now",
      target_tier: "business",
      referral_discount_micros: 4_000_000,
      amount_due_micros: 36_000_000,
    });

    expect(await screen.findByText("邀请首单优惠")).toBeTruthy();
    expect(screen.getByText("-$4")).toBeTruthy();
  });

  it("没有首单优惠时不渲染那一行", async () => {
    await checkoutWith({ action: "activate_now", target_tier: "business" });
    expect(await screen.findByText("实付")).toBeTruthy();
    expect(screen.queryByText("邀请首单优惠")).toBeNull();
  });

  it("extra 说的是叠加而不是换档", async () => {
    seedActivePlan();
    vi.spyOn(gateway, "fetchGatewaySubscription").mockResolvedValue(
      serverSaysActive(),
    );
    mockQuote({ action: "extra", target_tier: "extra" });
    renderDock();
    await userEvent.click(await screen.findByText("购买套餐"));
    await userEvent.click(await screen.findByText("购买加量包"));
    await userEvent.click(await screen.findByText(/^下一步/));

    expect(
      await screen.findByText(/加量包立即生效，与当前套餐额度叠加/),
    ).toBeTruthy();
    // 加量包不动订阅层，不该出现排队那条不退款的警告。
    expect(screen.queryByText(/此操作不退款/)).toBeNull();
  });
});

// 服务端说这个客户端版本太老（X-Client-Upgrade: required）。挡的**只有购买**
// —— 老版本转发 AI 流量是正常的，把整个客户端锁死会造成一批用户既用不了也不
// 知道为什么，而他们的订阅还在计费。
describe("LlmGatewaySubscriptionDock 版本过旧", () => {
  it("挡住购买入口并说明原因", async () => {
    seedActivePlan();
    vi.spyOn(gateway, "fetchGatewaySubscription").mockResolvedValue(
      serverSaysActive(),
    );
    const createOrder = vi.spyOn(gateway, "createPlanOrder");
    recordUpgradeSignal("required");
    renderDock();

    const buy = await screen.findByText("购买套餐");
    expect(buy.closest("button")!.disabled).toBe(true);
    expect(await screen.findByText(/当前版本过旧/)).toBeTruthy();

    await userEvent.click(buy);
    expect(screen.queryByText("选择套餐 · 微信支付")).toBeNull();
    expect(createOrder).not.toHaveBeenCalled();
  });

  it("转发和其它功能不受影响", async () => {
    seedActivePlan();
    vi.spyOn(gateway, "fetchGatewaySubscription").mockResolvedValue(
      serverSaysActive(),
    );
    recordUpgradeSignal("required");
    renderDock();

    // 这才是老版本用户真正在做的事，买不了套餐不该连活都干不了。
    await userEvent.click(await startButton());
    await waitFor(() =>
      expect(providersApi.startForwarding).toHaveBeenCalled(),
    );
  });

  it("suggest 不挡任何东西", async () => {
    seedActivePlan();
    vi.spyOn(gateway, "fetchGatewaySubscription").mockResolvedValue(
      serverSaysActive(),
    );
    recordUpgradeSignal("suggest");
    renderDock();

    const buy = await screen.findByText("购买套餐");
    expect(buy.closest("button")!.disabled).toBe(false);
    expect(screen.queryByText(/当前版本过旧/)).toBeNull();
  });
});

// 转发期间 token 轮换必须走「只改凭据」的窄路径。走 update 的话，
// buildGatewayProvider 造的是只有凭据的最小配置，而后端在转发期间对 update
// 是整文件写，会把用户 live 里的其它配置削光。
describe("LlmGatewaySubscriptionDock token 刷新", () => {
  beforeEach(() => {
    vi.spyOn(providersApi, "refreshForwardingCredentials").mockResolvedValue(
      undefined as never,
    );
    vi.mocked(providersApi.getAll).mockResolvedValue({
      "llm-gateway-local": {
        id: "llm-gateway-local",
        name: "LLM Gateway",
        settingsConfig: {},
      },
    } as never);
  });

  it("转发开着时走窄路径，不整份改写供应商条目", async () => {
    seedActivePlan();
    vi.mocked(providersApi.isForwarding).mockResolvedValue(true);
    vi.spyOn(gateway, "refreshGatewayToken").mockResolvedValue({
      token_type: "Bearer",
      access_token: "new-access-token",
      refresh_token: "refresh-token",
      expires_in: 3600,
    });

    renderDock("claude");
    await userEvent.click(await screen.findByText("刷新 Auth Token"));

    await waitFor(() =>
      expect(providersApi.refreshForwardingCredentials).toHaveBeenCalledWith(
        "claude",
        expect.any(String),
        expect.any(String),
      ),
    );
    // 断言限定在被转发的那个 app：Claude Desktop 不走转发（它写的是 Desktop 自己
    // 的 3P profile），刷新 token 时用普通 update 同步它的条目是预期行为。
    expect(providersApi.update).not.toHaveBeenCalledWith(
      expect.anything(),
      "claude",
    );
  });

  it("转发没开时仍走普通 update", async () => {
    seedActivePlan();
    vi.mocked(providersApi.isForwarding).mockResolvedValue(false);
    vi.spyOn(gateway, "refreshGatewayToken").mockResolvedValue({
      token_type: "Bearer",
      access_token: "new-access-token",
      refresh_token: "refresh-token",
      expires_in: 3600,
    });

    renderDock("claude");
    await userEvent.click(await screen.findByText("刷新 Auth Token"));

    await waitFor(() => expect(providersApi.update).toHaveBeenCalled());
    expect(providersApi.refreshForwardingCredentials).not.toHaveBeenCalled();
  });
});

// 两步登录。四件客户端最容易做错的事，每件一个 case：
//  1. 409 不是登录失败 —— 当成失败就会清凭据、弹「账号或密码错误」，用户被
//     一个其实正确的密码挡在门外，而且永远看不到验证码输入框。
//  2. 第二条腿不许自报设备 —— 服务端从 challenge 取设备，客户端多送一个
//     device_name 就是把「从邮箱捞到码的人不能换到自己机器」这条拆了。
//  3. challenge 失效和验证码打错必须分开 —— 前者要重新登录，后者留在原地。
//  4. 服务端没要第二因子时，登录流程一步都不能变。
describe("LlmGatewaySubscriptionDock 两步登录", () => {
  const CHALLENGE: gateway.GatewayLoginChallenge = {
    kind: "challenge",
    challengeId: "lch_abcdef123456",
    emailHint: "t*****@example.com",
    expiresIn: 600,
    sent: true,
  };

  function sessionResult(): gateway.GatewayLoginResult {
    return {
      token_type: "Bearer",
      access_token: "access-token",
      refresh_token: "refresh-token",
      expires_in: 3600,
      user: {
        id: "user_1",
        username: "tester",
        email: "tester@example.com",
        role: "user",
        email_verified: true,
      },
      account: { id: "acct_1" },
      subscription: { active: true, tier: "starter" },
    };
  }

  /** 登出状态开着 dock，填好账号密码点登录。 */
  async function submitLogin() {
    localStorage.setItem(DOCK_OPEN_KEY, "1");
    renderDock();
    await userEvent.type(
      await screen.findByPlaceholderText("用户名"),
      "tester",
    );
    await userEvent.type(screen.getByPlaceholderText("密码"), "pw12345678");
    // 「登录」有两个：上面的 tab 和底部的提交按钮。要的是后者。
    const buttons = screen.getAllByRole("button", { name: "登录" });
    await userEvent.click(buttons[buttons.length - 1]);
  }

  it("密码对但要验证码时进验证屏，不当成登录失败", async () => {
    vi.spyOn(gateway, "loginGateway").mockResolvedValue(CHALLENGE);

    await submitLogin();

    // 打码后的邮箱要显示出来：多个邮箱的人得知道开哪个收件箱。
    expect(await screen.findByText("验证登录")).toBeInTheDocument();
    expect(screen.getByText("t*****@example.com")).toBeInTheDocument();
    // 密码是对的，绝不能弹「账号或密码错误」。
    expect(toasts.error).not.toHaveBeenCalled();
  });

  it("第二条腿只发 challenge_id 和验证码，不带设备信息", async () => {
    vi.spyOn(gateway, "loginGateway").mockResolvedValue(CHALLENGE);
    const verify = vi
      .spyOn(gateway, "verifyGatewayLogin")
      .mockResolvedValue(sessionResult());

    await submitLogin();
    await userEvent.type(
      await screen.findByPlaceholderText("000000"),
      "123456",
    );
    await userEvent.click(screen.getByRole("button", { name: "完成登录" }));

    await waitFor(() => expect(verify).toHaveBeenCalled());
    // 精确相等而不是 objectContaining：多带一个 device_name 就是把
    // 「邮箱里捞到码的人换不到自己机器」这条防护拆了，必须测得出来。
    expect(verify).toHaveBeenCalledWith({
      challengeId: "lch_abcdef123456",
      code: "123456",
    });
  });

  it("验证成功后和单步登录走同一条尾巴：写供应商条目、进账号屏", async () => {
    vi.spyOn(gateway, "loginGateway").mockResolvedValue(CHALLENGE);
    vi.spyOn(gateway, "verifyGatewayLogin").mockResolvedValue(sessionResult());

    await submitLogin();
    await userEvent.type(
      await screen.findByPlaceholderText("000000"),
      "123456",
    );
    await userEvent.click(screen.getByRole("button", { name: "完成登录" }));

    // 漏了这一步的话条目里是空凭据，Claude Code 那边会一直 401。
    await waitFor(() =>
      expect(toasts.success).toHaveBeenCalledWith("登录成功"),
    );
    expect(providersApi.add).toHaveBeenCalled();
  });

  it("验证码打错时留在验证屏，不用重头登录", async () => {
    vi.spyOn(gateway, "loginGateway").mockResolvedValue(CHALLENGE);
    vi.spyOn(gateway, "verifyGatewayLogin").mockRejectedValue(
      new GatewayApiError(400, "invalid_code"),
    );

    await submitLogin();
    await userEvent.type(
      await screen.findByPlaceholderText("000000"),
      "111111",
    );
    await userEvent.click(screen.getByRole("button", { name: "完成登录" }));

    await waitFor(() =>
      expect(toasts.error).toHaveBeenCalledWith("验证码不正确"),
    );
    // 服务端不会因为一次手误作废 challenge，客户端也不该把人踢回登录屏。
    expect(screen.getByText("验证登录")).toBeInTheDocument();
  });

  it.each([
    ["invalid_challenge", 400, "登录已失效，请重新登录"],
    ["challenge_expired", 410, "登录已超时，请重新登录"],
  ])("challenge %s 时退回登录屏重来", async (code, status, message) => {
    vi.spyOn(gateway, "loginGateway").mockResolvedValue(CHALLENGE);
    vi.spyOn(gateway, "verifyGatewayLogin").mockRejectedValue(
      new GatewayApiError(status, code),
    );

    await submitLogin();
    await userEvent.type(
      await screen.findByPlaceholderText("000000"),
      "123456",
    );
    await userEvent.click(screen.getByRole("button", { name: "完成登录" }));

    // challenge 没了，再输几次码也没用——必须回去重走密码那条腿。
    await waitFor(() => expect(toasts.error).toHaveBeenCalledWith(message));
    expect(await screen.findByText("登录 llm_gateway")).toBeInTheDocument();
  });

  it("sent=false 时说「已经发过一封」而不是报错", async () => {
    vi.spyOn(gateway, "loginGateway").mockResolvedValue({
      ...CHALLENGE,
      sent: false,
    });

    await submitLogin();

    // 冷却压住的是**新**邮件，上一封的码仍然有效——这是提示，不是失败。
    await waitFor(() =>
      expect(toasts.info).toHaveBeenCalledWith(
        "刚发过验证码，请查收上一封邮件",
      ),
    );
    expect(toasts.error).not.toHaveBeenCalled();
    expect(await screen.findByText("验证登录")).toBeInTheDocument();
  });

  it("服务端没要第二因子时，登录一步到位", async () => {
    vi.spyOn(gateway, "loginGateway").mockResolvedValue({
      kind: "session",
      ...sessionResult(),
    });
    const verify = vi.spyOn(gateway, "verifyGatewayLogin");

    await submitLogin();

    await waitFor(() =>
      expect(toasts.success).toHaveBeenCalledWith("登录成功"),
    );
    // 没开这个功能的服务端下，客户端不该多打一个请求、也不该闪一下验证屏。
    expect(verify).not.toHaveBeenCalled();
    expect(screen.queryByText("验证登录")).not.toBeInTheDocument();
  });

  it("密码真错了还是报「账号或密码错误」", async () => {
    vi.spyOn(gateway, "loginGateway").mockRejectedValue(
      new GatewayApiError(401, ""),
    );

    await submitLogin();

    await waitFor(() =>
      expect(toasts.error).toHaveBeenCalledWith("账号或密码错误"),
    );
    expect(screen.queryByText("验证登录")).not.toBeInTheDocument();
  });
});

describe("LlmGatewaySubscriptionDock 模型份额", () => {
  const fableCap = (
    fiveUtil: number,
    weekUtil = 10,
  ): gateway.GatewayModelCap => ({
    id: "msc_fable",
    label: "Fable",
    match: "claude-fable-",
    share_bps: 5000,
    five_hour: {
      utilization: fiveUtil,
      resets_at: "2099-01-01T05:00:00Z",
      cap_micros: 50_000_000,
      charged_micros: fiveUtil * 500_000,
    },
    seven_day: {
      utilization: weekUtil,
      resets_at: "2099-01-07T00:00:00Z",
      cap_micros: 250_000_000,
      charged_micros: weekUtil * 2_500_000,
    },
  });

  it("账号屏在总用量条下面列出份额上限，到顶时说明其它模型仍可用", async () => {
    seedActivePlan();
    vi.spyOn(gateway, "fetchGatewayUsage").mockResolvedValue({
      five_hour: { utilization: 55, resets_at: "2099-01-01T05:00:00Z" },
      seven_day: { utilization: 11, resets_at: "2099-01-07T00:00:00Z" },
      model_caps: [fableCap(100)],
    });
    renderDock();

    // 默认折叠：只有一行汇总，用得最多的那个份额标红。
    const toggle = await screen.findByRole("button", { name: /Fable 份额/ });
    expect(toggle).toHaveTextContent("最高 100.0%");
    expect(screen.queryByText("· 最多占 50%")).not.toBeInTheDocument();

    await userEvent.click(toggle);

    // 两个窗口的份额条在折叠区里挨着，标题写明窗口。
    expect(await screen.findByText(/^Fable 5 小时/)).toBeTruthy();
    expect(screen.getByText(/^Fable 7 天/)).toBeTruthy();
    expect(screen.getAllByText("· 最多占 50%")).toHaveLength(2);
    expect(screen.getByText("Fable 份额已用完，其它模型仍可使用")).toBeTruthy();
    // 「按模型查看」入口已去掉：客户端不再提供按模型拆分的用量页。
    expect(screen.queryByText("按模型查看")).not.toBeInTheDocument();
  });

  it("没用过 Fable 时条是 0，总额度挤掉的部分另起一行说明", async () => {
    seedActivePlan();
    // 份额 50%，周总用量 73.3%：总额度只剩 26.7%，Fable 的份额够不着的部分是
    // 46.6%，但 Fable 自己一分没花。
    const cap = fableCap(0, 46.6);
    cap.five_hour!.own_utilization = 0;
    cap.seven_day!.own_utilization = 0;
    vi.spyOn(gateway, "fetchGatewayUsage").mockResolvedValue({
      five_hour: { utilization: 10, resets_at: "2099-01-01T05:00:00Z" },
      seven_day: { utilization: 73.3, resets_at: "2099-01-07T00:00:00Z" },
      model_caps: [cap],
    });
    renderDock();

    const toggle = await screen.findByRole("button", { name: /Fable 份额/ });
    // 折叠行只看收起来的条：Fable 自己没用，就是 0，不再显示成 46.6%。
    expect(toggle).toHaveTextContent("最高 0.0%");
    await userEvent.click(toggle);

    expect(screen.queryByText("46.6%")).not.toBeInTheDocument();
    expect(screen.getAllByText("0.0%")).toHaveLength(2);
    expect(
      screen.getByText("受总额度限制，Fable 还可用总额度的 26.7%"),
    ).toBeTruthy();
    // 5 小时窗口没被总额度卡住，不多说一句。
    expect(screen.getAllByText(/受总额度限制/)).toHaveLength(1);
    expect(screen.queryByText(/份额已用完/)).not.toBeInTheDocument();
  });

  it("总额度用完而 Fable 没用完时，说是总额度的事", async () => {
    seedActivePlan();
    const cap = fableCap(100);
    cap.five_hour!.own_utilization = 20;
    vi.spyOn(gateway, "fetchGatewayUsage").mockResolvedValue({
      five_hour: { utilization: 100, resets_at: "2099-01-01T05:00:00Z" },
      seven_day: { utilization: 30, resets_at: "2099-01-07T00:00:00Z" },
      model_caps: [cap],
    });
    renderDock();

    await userEvent.click(
      await screen.findByRole("button", { name: /Fable 份额/ }),
    );
    expect(screen.getByText("总额度已用完，Fable 暂不可用")).toBeTruthy();
    expect(screen.queryByText(/份额已用完/)).not.toBeInTheDocument();
  });

  it("老服务端不返回 model_caps 时照常显示，不多出任何份额条", async () => {
    seedActivePlan();
    vi.spyOn(gateway, "fetchGatewayUsage").mockResolvedValue({
      five_hour: { utilization: 20, resets_at: "2099-01-01T05:00:00Z" },
      seven_day: { utilization: 4, resets_at: "2099-01-07T00:00:00Z" },
    });
    renderDock();

    expect(await screen.findByText("5 小时")).toBeTruthy();
    expect(screen.queryByText(/最多占/)).not.toBeInTheDocument();
  });
});

describe("LlmGatewaySubscriptionDock 按厂商分组的用量", () => {
  const win = (utilization: number) => ({
    utilization,
    resets_at: "2099-01-01T05:00:00Z",
  });

  it("Claude、GPT、通用三组都有时各显示一组用量条", async () => {
    seedActivePlan();
    vi.spyOn(gateway, "fetchGatewayUsage").mockResolvedValue({
      five_hour: win(10),
      seven_day: win(2),
      vendors: [
        { vendor: "claude", five_hour: win(10), seven_day: win(2) },
        { vendor: "openai", five_hour: win(70), seven_day: win(30) },
        { five_hour: win(5), seven_day: win(1) },
      ],
    });
    renderDock();

    expect(await screen.findByText("GPT")).toBeTruthy();
    expect(screen.getByText("Claude")).toBeTruthy();
    expect(screen.getByText("通用")).toBeTruthy();
    expect(screen.getAllByText("5 小时")).toHaveLength(3);
    expect(screen.getAllByText("7 天")).toHaveLength(3);
    expect(screen.getByText("70.0%")).toBeTruthy();
  });

  it("只买了 GPT 时只显示 GPT 那一组", async () => {
    seedActivePlan();
    vi.spyOn(gateway, "fetchGatewayUsage").mockResolvedValue({
      five_hour: win(40),
      seven_day: win(8),
      vendors: [{ vendor: "openai", five_hour: win(40), seven_day: win(8) }],
    });
    renderDock();

    expect(await screen.findByText("GPT")).toBeTruthy();
    expect(screen.queryByText("Claude")).not.toBeInTheDocument();
    expect(screen.getAllByText("5 小时")).toHaveLength(1);
  });

  it("只有不绑定厂商的套餐时显示为通用", async () => {
    seedActivePlan();
    vi.spyOn(gateway, "fetchGatewayUsage").mockResolvedValue({
      five_hour: win(15),
      seven_day: win(3),
      vendors: [{ five_hour: win(15), seven_day: win(3) }],
    });
    renderDock();

    expect(await screen.findByText("通用")).toBeTruthy();
    expect(screen.getAllByText("5 小时")).toHaveLength(1);
  });

  it("老服务端没有 vendors 时照旧显示一组，不带厂商标题", async () => {
    seedActivePlan();
    vi.spyOn(gateway, "fetchGatewayUsage").mockResolvedValue({
      five_hour: win(20),
      seven_day: win(4),
    });
    renderDock();

    expect(await screen.findByText("5 小时")).toBeTruthy();
    expect(screen.getAllByText("5 小时")).toHaveLength(1);
    expect(screen.queryByText("通用")).not.toBeInTheDocument();
  });
});

describe("LlmGatewaySubscriptionDock 每份额度的周刷新（#79）", () => {
  const sub = (
    patch: Partial<gateway.GatewaySubscriptionPlan> = {},
  ): gateway.GatewaySubscriptionPlan => ({
    grant_id: "grant_a1",
    tier: "pro",
    role: "subscription",
    kind: "subscription",
    label: "$100",
    usage_micros_per_5h: 0,
    usage_micros_per_week: 0,
    valid_from: "2099-01-01T00:00:00Z",
    valid_until: "2099-02-20T09:00:00Z",
    week_resets_at: "2099-01-28T09:00:00Z",
    week_utilization: 25,
    ...patch,
  });
  const pack = (
    grant_id: string,
    patch: Partial<gateway.GatewaySubscriptionPlan> = {},
  ): gateway.GatewaySubscriptionPlan => ({
    ...sub(),
    grant_id,
    tier: "extra",
    role: "extra",
    kind: "pack",
    label: "加量包",
    ...patch,
  });
  const gift = pack("grant_d4", {
    kind: "gift",
    label: "专属额度",
    title: "新春回馈",
    week_resets_at: "2099-01-31T10:00:00Z",
    week_utilization: 0,
  });

  function seedPlans(plans: gateway.GatewaySubscriptionPlan[]) {
    seedActivePlan();
    const login = JSON.parse(localStorage.getItem(LOGIN_KEY)!);
    login.subscription = { active: true, tier: "pro", plans };
    localStorage.setItem(LOGIN_KEY, JSON.stringify(login));
    vi.spyOn(gateway, "fetchGatewaySubscription").mockResolvedValue({
      subscription: login.subscription,
    });
    vi.spyOn(gateway, "fetchGatewayUsage").mockResolvedValue({
      five_hour: { utilization: 27.4, resets_at: "2099-01-01T05:00:00Z" },
      seven_day: { utilization: 18.2, resets_at: "2099-01-25T08:00:00Z" },
    });
  }

  const ACCEPTANCE = [
    sub(),
    // 下次周刷新前就到期：服务端不给 week_resets_at。
    pack("grant_c3", {
      valid_until: "2099-01-25T08:00:00Z",
      week_resets_at: undefined,
      week_utilization: 64.5,
    }),
    pack("grant_b2", {
      week_resets_at: "2099-01-30T14:00:00Z",
      week_utilization: 0,
    }),
    gift,
  ];

  it("验收：订阅常显，两份加量包和赠送收在折叠行里，各自一条", async () => {
    seedPlans(ACCEPTANCE);
    renderDock();

    expect(await screen.findByText("7 天 · 订阅")).toBeInTheDocument();
    expect(screen.getByText("25.0%")).toBeInTheDocument();
    expect(
      screen.getByText(`${formatWeekReset("2099-01-28T09:00:00Z")} 刷新`),
    ).toBeInTheDocument();
    // 拆开之后不再有那条总的「7 天」。
    expect(screen.queryByText("7 天")).toBeNull();
    expect(screen.queryByText("7 天 · 加量")).toBeNull();

    const toggle = screen.getByRole("button", { name: /加量 ×2、赠送/ });
    expect(toggle).toHaveTextContent("最高 64.5%");
    await userEvent.click(toggle);

    expect(screen.getAllByText("7 天 · 加量")).toHaveLength(2);
    expect(screen.getByText("7 天 · 赠送")).toBeInTheDocument();
    // 刷新前到期的那份：写到期日，不写刷新时间。
    expect(screen.getByText(/^\d{1,2}\/\d{1,2} 到期 · 不再刷新$/)).toBeTruthy();
    expect(
      screen.getByText(`${formatWeekReset("2099-01-30T14:00:00Z")} 刷新`),
    ).toBeInTheDocument();
    expect(
      screen.getByText(`${formatWeekReset("2099-01-31T10:00:00Z")} 刷新`),
    ).toBeInTheDocument();
  });

  it("用满的那份写什么时候恢复，折叠行标红", async () => {
    seedPlans([sub(), pack("grant_b2", { week_utilization: 100 })]);
    renderDock();

    const toggle = await screen.findByRole("button", { name: /^加量/ });
    expect(toggle).toHaveTextContent("最高 100.0%");
    expect(screen.getByText("最高 100.0%")).toHaveClass("text-red-500");
    await userEvent.click(toggle);
    expect(
      screen.getByText(
        `已用完 · ${formatWeekReset("2099-01-28T09:00:00Z")} 恢复`,
      ),
    ).toBeInTheDocument();
  });

  it("订阅已过期、只剩加量包时直接显示，没有折叠行", async () => {
    seedPlans([pack("grant_b2", { week_utilization: 12 })]);
    renderDock();

    expect(await screen.findByText("7 天 · 加量")).toBeInTheDocument();
    expect(screen.getByText("12.0%")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /加量/ })).toBeNull();
  });

  it("老服务端（没有 kind / week_*）：还是一条总的「7 天 · x 重置」", async () => {
    seedPlans(
      ACCEPTANCE.map(
        ({ kind: _k, week_resets_at: _r, week_utilization: _u, ...p }) => p,
      ),
    );
    renderDock();

    expect(await screen.findByText("7 天")).toBeInTheDocument();
    expect(screen.getByText("18.2%")).toBeInTheDocument();
    expect(screen.queryByText(/^7 天 · /)).toBeNull();
    expect(screen.queryByRole("button", { name: /加量|赠送/ })).toBeNull();
  });

  it("打开面板时重读套餐，分份的百分比跟着变", async () => {
    seedPlans([sub()]);
    vi.spyOn(gateway, "fetchGatewaySubscription").mockResolvedValue({
      subscription: {
        active: true,
        tier: "pro",
        plans: [sub({ week_utilization: 40 })],
      },
    });
    renderDock();

    expect(await screen.findByText("40.0%")).toBeInTheDocument();
    expect(gateway.fetchGatewaySubscription).toHaveBeenCalled();
  });

  it("按厂商分组时每组拆自己那几份：订阅常显，加量收起后回到自己那组", async () => {
    seedPlans([
      sub({ vendor: "claude" }),
      pack("grant_c3", { vendor: "claude", week_utilization: 64.5 }),
      sub({
        grant_id: "grant_g1",
        vendor: "openai",
        week_resets_at: "2099-01-26T06:00:00Z",
        week_utilization: 58,
      }),
      // 没绑定厂商的赠送：「通用」组里没有订阅，直接显示。
      gift,
    ]);
    const win = (utilization: number) => ({
      utilization,
      resets_at: "2099-01-01T05:00:00Z",
    });
    vi.spyOn(gateway, "fetchGatewayUsage").mockResolvedValue({
      five_hour: win(27),
      seven_day: win(18),
      vendors: [
        { vendor: "claude", five_hour: win(27), seven_day: win(18) },
        { vendor: "openai", five_hour: win(12), seven_day: win(58) },
        { five_hour: win(0), seven_day: win(0) },
      ],
    });
    renderDock();

    expect(await screen.findByText("GPT")).toBeInTheDocument();
    expect(screen.getAllByText("5 小时")).toHaveLength(3);
    // 组标题已经写了厂商，条目标题不重复。
    expect(screen.getAllByText("7 天 · 订阅")).toHaveLength(2);
    expect(screen.getByText("7 天 · 赠送")).toBeInTheDocument();
    expect(screen.queryByText("7 天")).toBeNull();
    expect(screen.queryByText("7 天 · 加量")).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: /^加量/ }));
    const packBar = screen.getByText("7 天 · 加量");
    // 展开后加量包出现在 Claude 那组里，不在 GPT 组：它所在那一组的第一行
    // 就是组标题。
    const group = packBar.closest<HTMLElement>(".space-y-2\\.5")!;
    expect(group.firstElementChild).toHaveTextContent(/^Claude$/);
  });

  it("服务端按份给了 5 小时：每份各一条 5 小时，不再画总的那条", async () => {
    // prod 2026-11-04：这个 5 小时没花钱，周只剩一点，总的 5 小时却显示 10%。
    // 按份画的是这一份自己花了多少。
    seedPlans([
      sub({
        five_hour_utilization: 0,
        five_hour_resets_at: undefined,
        week_utilization: 77.7,
      }),
    ]);
    renderDock();

    expect(await screen.findByText("5 小时 · 订阅")).toBeInTheDocument();
    expect(screen.getByText("0.0%")).toBeInTheDocument();
    expect(screen.getByText("77.7%")).toBeInTheDocument();
    // 总的 5 小时（27.4%）不画。
    expect(screen.queryByText("5 小时")).toBeNull();
    expect(screen.queryByText("27.4%")).toBeNull();
    // 窗口还没扣过钱：不写重置时间。
    expect(screen.queryByText(/ 重置$/)).toBeNull();
  });

  it("没有 5 小时限额的那份不画 5 小时；被 5 小时卡住的那份写什么时候恢复", async () => {
    seedPlans([
      sub({
        five_hour_utilization: 100,
        five_hour_resets_at: "2099-01-01T05:00:00Z",
      }),
      // 这份没有 5 小时限额：服务端不带 five_hour_ 字段。
      pack("grant_b2", { week_utilization: 30 }),
    ]);
    renderDock();

    expect(await screen.findByText("5 小时 · 订阅")).toBeInTheDocument();
    expect(
      screen.getByText(
        `已用完 · ${formatWeekReset("2099-01-01T05:00:00Z")} 恢复`,
      ),
    ).toBeInTheDocument();
    const toggle = screen.getByRole("button", { name: /^加量/ });
    await userEvent.click(toggle);
    expect(screen.getByText("7 天 · 加量")).toBeInTheDocument();
    expect(screen.queryByText("5 小时 · 加量")).toBeNull();
    expect(screen.queryByText("5 小时")).toBeNull();
  });

  it("加量包的 5 小时收进折叠行，折叠行的最高值算上它", async () => {
    seedPlans([
      sub({ five_hour_utilization: 10 }),
      pack("grant_b2", { five_hour_utilization: 92, week_utilization: 30 }),
    ]);
    renderDock();

    const toggle = await screen.findByRole("button", { name: /^加量/ });
    expect(toggle).toHaveTextContent("最高 92.0%");
    expect(screen.queryByText("5 小时 · 加量")).toBeNull();
    await userEvent.click(toggle);
    expect(screen.getByText("5 小时 · 加量")).toBeInTheDocument();
  });

  it("kind 是 extra（服务端认不出来源）时按赠送显示，不丢", async () => {
    seedPlans([sub(), pack("grant_x", { kind: "extra", week_utilization: 9 })]);
    renderDock();

    await userEvent.click(await screen.findByRole("button", { name: /^赠送/ }));
    expect(screen.getByText("7 天 · 赠送")).toBeInTheDocument();
    expect(screen.getByText("9.0%")).toBeInTheDocument();
  });

  it("展开折叠行时面板内容区钉在展开前的高度，收起后放开", async () => {
    seedPlans(ACCEPTANCE);
    const spy = vi
      .spyOn(HTMLElement.prototype, "offsetHeight", "get")
      .mockReturnValue(480);
    renderDock();

    const toggle = await screen.findByRole("button", { name: /加量 ×2/ });
    await userEvent.click(toggle);
    const body = toggle.closest<HTMLElement>('[style*="height"]');
    expect(body?.style.height).toBe("480px");

    await userEvent.click(toggle);
    expect(toggle.closest('[style*="height"]')).toBeNull();
    spy.mockRestore();
  });
});

describe("LlmGatewaySubscriptionDock 与应用设置页同步", () => {
  it("在设置页改了资料后，面板读到的是新值，且面板里不再有脱敏入口", async () => {
    seedActivePlan();
    renderDock();
    await screen.findByText("登出");
    // 入口已搬到应用设置页，面板里不该再出现。
    expect(screen.queryByText("发送前隐藏密钥")).not.toBeInTheDocument();

    act(() =>
      gateway.updateGatewayUserProfile({
        id: "user_1",
        username: "tester",
        email: "tester@example.com",
        role: "user",
        email_verified: true,
        redact_secrets: true,
      }),
    );
    // 面板随后写回缓存（比如刷新订阅）时不能把设置页刚开的开关覆盖回去。
    const cached = JSON.parse(localStorage.getItem(LOGIN_KEY)!);
    expect(cached.user.redact_secrets).toBe(true);
  });
});

describe("LlmGatewaySubscriptionDock 购买屏价格来自服务端", () => {
  it("档位卡片和周期列表原样显示目录里的金额，不在本地乘折扣", async () => {
    seedActivePlan();
    vi.spyOn(gateway, "fetchGatewaySubscription").mockResolvedValue(
      serverSaysActive(),
    );
    // 故意给一组任何本地折扣表都乘不出来的数：Pro 卡片 $99，6 个月 $555。
    // 屏幕上出现的如果是 $570 / $95，就说明客户端还在自己算。
    vi.spyOn(gateway, "fetchPlanCatalog").mockResolvedValue({
      ...CATALOG,
      plans: CATALOG.plans.map((p) =>
        p.id === "pro"
          ? {
              ...p,
              price_usd_micros: 99_000_000,
              prices: [
                catalogPrice("1m", 99, 99, 99),
                catalogPrice("6m", 555, 600, 92.5),
              ],
            }
          : p,
      ),
    });

    renderDock();
    await userEvent.click(await screen.findByText("购买套餐"));
    await userEvent.click(await screen.findByText("$99"));

    expect(await screen.findByText("$555")).toBeTruthy();
    expect(screen.getByText("省 $45")).toBeTruthy();
    expect(screen.getByText(/\$92\.50\/月/)).toBeTruthy();
    expect(screen.getByText("95折")).toBeTruthy();
    // 服务端没列的周期就不显示。
    expect(screen.queryByText("12 个月")).toBeNull();
    expect(screen.queryByText("$570")).toBeNull();
  });

  it("档位、周期、厂商的文案也原样来自目录，不用本地的说法", async () => {
    // 每个字段都给一个本地不可能写出来的值：屏幕上出现的如果是「最受欢迎」
    // 「5× Starter 用量」「1 个月」「Claude 系列模型」，就说明客户端还留着
    // 自己那一份。
    seedActivePlan();
    vi.spyOn(gateway, "fetchGatewaySubscription").mockResolvedValue(
      serverSaysActive(),
    );
    vi.spyOn(gateway, "fetchPlanCatalog").mockResolvedValue({
      ...CATALOG,
      vendors: ["claude"],
      vendor_details: [
        { id: "claude", label: "克劳德", blurb: "服务端写的厂商说明" },
      ],
      copy: {
        ...COPY,
        vendor_note: "服务端写的厂商须知",
        by_vendor: {
          claude: {
            subscription_title: "服务端的订阅卡标题",
            subscription_hint: "服务端的订阅卡说明",
            extra_hint: "服务端的加量包卡说明",
            extra_blocked: "",
          },
        },
      },
      plans: CATALOG.plans.map((p) =>
        p.id === "pro"
          ? {
              ...p,
              blurb: "服务端写的 Pro 小字",
              description: "服务端写的 Pro 说明",
              badge: "店长推荐",
            }
          : { ...p, badge: "" },
      ),
      periods: CATALOG.periods.map((p) =>
        p.key === "1m" ? { ...p, label: "整整一个月" } : p,
      ),
    });

    renderDock();
    await userEvent.click(await screen.findByText("购买套餐"));
    expect(await screen.findByText("克劳德")).toBeTruthy();
    expect(screen.getByText("服务端写的厂商说明")).toBeTruthy();
    expect(screen.getByText("服务端写的厂商须知")).toBeTruthy();

    await userEvent.click(screen.getByText("克劳德"));
    expect(await screen.findByText("服务端的订阅卡标题")).toBeTruthy();
    expect(screen.getByText("服务端的订阅卡说明")).toBeTruthy();
    expect(screen.getByText("服务端的加量包卡说明")).toBeTruthy();
    expect(screen.getByText("店长推荐")).toBeTruthy();
    expect(screen.getByText("服务端写的 Pro 小字")).toBeTruthy();
    expect(screen.queryByText("最受欢迎")).toBeNull();

    await userEvent.click(screen.getByText("$100"));
    expect(await screen.findByText("服务端写的 Pro 说明")).toBeTruthy();
    expect(screen.getByText("整整一个月")).toBeTruthy();
    expect(screen.queryByText("1 个月")).toBeNull();
  });

  it("拿不到目录时不显示任何价格，给重试", async () => {
    seedActivePlan();
    vi.spyOn(gateway, "fetchGatewaySubscription").mockResolvedValue(
      serverSaysActive(),
    );
    const fetchCatalog = vi
      .spyOn(gateway, "fetchPlanCatalog")
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(CATALOG);

    renderDock();
    await userEvent.click(await screen.findByText("购买套餐"));

    expect(await screen.findByText("价格加载失败")).toBeTruthy();
    expect(screen.queryByText("$20")).toBeNull();
    expect(screen.queryByText("$100")).toBeNull();

    await userEvent.click(screen.getByText("重试"));
    expect(await screen.findByText("$100")).toBeTruthy();
    expect(fetchCatalog).toHaveBeenCalledTimes(2);
  });
});

// llm_gateway#325 起加量包的新规则：必须有生效的付费套餐（赠送额度不算）、
// 最多同时持有 2 个、20 以上只能买 40/60/80（Business 半价后来取消了，一律
// 原价）。规则全在服务端，客户端读 GET /v1/plans 的 extra 块来显示；这些 case
// 盯的是「读到了就照着显示」和「被拒了能看懂」。
describe("LlmGatewaySubscriptionDock 加量包规则", () => {
  // 一个单位的价：charge / list / 每月或每周折算。
  function price(period: string, charge: number, list = charge) {
    const weeks = period.endsWith("w") ? Number(period.slice(0, -1)) : 0;
    return weeks
      ? catalogPrice(period, charge, list, charge / weeks, "week")
      : catalogPrice(
          period,
          charge,
          list,
          charge / Number(period.slice(0, -1)),
        );
  }
  // 能不能买、为什么不能买的句子是服务端按用户状态写的，和 eligibility 一起
  // 下发；这里两样一起桩。目录列了厂商，openExtra 会先选 Claude。
  function mockCatalog(
    eligibility: gateway.GatewayExtraEligibility,
    claudeCopy: gateway.GatewayVendorPurchaseCopy = COPY.by_vendor!.claude,
  ): ReturnType<typeof vi.spyOn> {
    return vi.spyOn(gateway, "fetchPlanCatalog").mockResolvedValue({
      ...CATALOG,
      vendors: ["claude"],
      copy: { ...COPY, by_vendor: { claude: claudeCopy } },
      extra: {
        unit_price_micros: 20_000_000,
        max_units: 99,
        prices: [
          price("1w", 5),
          price("2w", 10),
          price("3w", 15),
          price("1m", 20),
          price("3m", 60),
          price("6m", 120),
          price("12m", 240),
        ],
        bulk_step_units: 20,
        requires_plan: true,
        max_concurrent_paid_packs: 2,
        units_rule_text: "可选 1–20，或 40、60、80",
        units_text:
          "{units} 单位 = {units}× Starter 的用量，叠加在当前套餐之上",
        eligibility,
        eligibility_by_vendor: { claude: eligibility },
      },
    });
  }
  const canBuy = {
    plan_in_force: true,
    active_paid_packs: 0,
    can_buy: true,
  };

  async function openExtra(pickVendor = true) {
    seedActivePlan();
    vi.spyOn(gateway, "fetchGatewaySubscription").mockResolvedValue(
      serverSaysActive(),
    );
    renderDock();
    await userEvent.click(await screen.findByText("购买套餐"));
    if (pickVendor) await userEvent.click(await screen.findByText("Claude"));
    await userEvent.click(await screen.findByText("购买加量包"));
    return await screen.findByRole("spinbutton");
  }

  it("20 单位按月：每单位原价，没有商务价", async () => {
    mockCatalog(canBuy);
    await openExtra();
    await userEvent.click(await screen.findByRole("button", { name: "20" }));
    // 照搬目录里一个单位的价，不乘单位数 —— 20 单位的实付以结账页的报价为准。
    const month = screen.getByText("1 个月").closest("button")!;
    expect(month.textContent).toContain("$20/单位");
    expect(month.textContent).not.toContain("$400");
    expect(screen.queryByText(/商务价/)).toBeNull();
    const week = screen.getByText("1 周").closest("button")!;
    expect(week.textContent).toContain("$5/单位");
  });

  it("没有付费套餐：置灰并显示服务端写的原因，可以直接去订阅", async () => {
    mockCatalog(
      {
        plan_in_force: false,
        active_paid_packs: 0,
        can_buy: false,
        reason: "subscription_required",
      },
      {
        subscription_title: "订阅套餐",
        subscription_hint: "按月付费，立即生效",
        extra_hint: "服务端：先订 Claude 套餐，送的额度不算",
        extra_blocked: "服务端：需要先订阅 Claude 套餐才能买 Claude 加量包",
      },
    );
    await openExtra();
    expect(
      await screen.findByText(
        "服务端：需要先订阅 Claude 套餐才能买 Claude 加量包",
      ),
    ).toBeTruthy();
    expect(screen.getByText(/^下一步/).closest("button")).toBeDisabled();
    // 「去订阅」按钮看的是 reason（机器字段），不是那句话。
    await userEvent.click(screen.getByText("去订阅套餐"));
    expect(await screen.findByText(/选择套餐 · 微信支付/)).toBeTruthy();
    // 意图卡片上那一格也是服务端的话。
    expect(
      screen.getByText("服务端：先订 Claude 套餐，送的额度不算"),
    ).toBeTruthy();
  });

  it("已持有 2 个加量包：置灰并说明上限", async () => {
    mockCatalog(
      {
        plan_in_force: true,
        active_paid_packs: 2,
        can_buy: false,
        reason: "extra_pack_limit",
      },
      {
        ...COPY.by_vendor!.claude,
        extra_hint: "已持有 2 个，到期后可再买",
        extra_blocked:
          "已持有 2 个加量包，最多同时持有 2 个，等其中一个到期后再买",
      },
    );
    await openExtra();
    expect(
      await screen.findByText(
        "已持有 2 个加量包，最多同时持有 2 个，等其中一个到期后再买",
      ),
    ).toBeTruthy();
    expect(screen.getByText(/^下一步/).closest("button")).toBeDisabled();
  });

  it("单位数只能是 1–20 或 40/60/80：失焦吸附、箭头跳档", async () => {
    mockCatalog(canBuy);
    const input = await openExtra();
    // 等目录到手（快捷选项出现）再测，否则还在老规则下。
    await screen.findByRole("button", { name: "80" });
    await userEvent.clear(input);
    await userEvent.type(input, "25");
    expect(screen.getByText("可选 1–20，或 40、60、80")).toBeTruthy();
    expect(screen.getByText(/^下一步/).closest("button")).toBeDisabled();
    await userEvent.tab();
    expect(input).toHaveValue(20);
    await userEvent.type(input, "{ArrowUp}");
    expect(input).toHaveValue(40);
    await userEvent.type(input, "{ArrowDown}");
    expect(input).toHaveValue(20);
    await userEvent.clear(input);
    await userEvent.type(input, "99");
    await userEvent.tab();
    expect(input).toHaveValue(80);
  });

  it("报价被拒（409 extra_pack_limit / subscription_required）：显示服务端的 message 并重拉目录", async () => {
    const cat = mockCatalog(canBuy);
    await openExtra();
    await screen.findByRole("button", { name: "80" });
    vi.spyOn(gateway, "fetchPlanQuote").mockRejectedValue(
      new GatewayApiError(409, "subscription_required", {
        error: "subscription_required",
        message: "服务端：套餐刚到期，先续上 Claude 套餐再买加量包",
      }),
    );
    await userEvent.click(screen.getByText(/^下一步/));
    expect(
      await screen.findByText(
        "服务端：套餐刚到期，先续上 Claude 套餐再买加量包",
      ),
    ).toBeTruthy();
    await waitFor(() => expect(cat).toHaveBeenCalledTimes(2));
  });

  it("下单被拒（400 invalid_extra_units）：toast 显示服务端的 message", async () => {
    mockCatalog(canBuy);
    await openExtra();
    await screen.findByRole("button", { name: "80" });
    mockQuote({ action: "extra", target_tier: "extra" });
    vi.spyOn(gateway, "createPlanOrder").mockRejectedValue(
      new GatewayApiError(400, "invalid_extra_units", {
        error: "invalid_extra_units",
        message: "加量包单位数不可用：可选 1–20，或 40、60、80",
      }),
    );
    await userEvent.click(screen.getByText(/^下一步/));
    await userEvent.click(await screen.findByText(/^微信支付/));
    await waitFor(() =>
      expect(toasts.error).toHaveBeenCalledWith(
        "加量包单位数不可用：可选 1–20，或 40、60、80",
      ),
    );
  });

  it("目录不带新规则字段（老网关）：按老规则 1–99 任选，也不拦", async () => {
    // CATALOG 的 extra 只有 #45 时的三个字段：没有步长、没有 eligibility。
    vi.spyOn(gateway, "fetchPlanCatalog").mockResolvedValue(CATALOG);
    const input = await openExtra(false);
    await userEvent.clear(input);
    await userEvent.type(input, "57");
    await userEvent.tab();
    expect(input).toHaveValue(57);
    expect(screen.queryByRole("button", { name: "80" })).toBeNull();
    expect(screen.getByText(/^下一步/).closest("button")).toBeEnabled();
  });
});

describe("LlmGatewaySubscriptionDock Claude Desktop", () => {
  it("和 Claude / Codex 一样是一个转发开关", async () => {
    // Desktop 的「live」是它自己的 3P profile 而不是 settings.json，但对用户来说
    // 没区别：面板上一个开关。早先把它排除出 FORWARDABLE_APPS，面板就只会显示
    // 「暂不支持转发」，等于告诉用户功能没做。
    seedActivePlan();
    renderDock("claude-desktop");

    expect(
      await screen.findByText(/^开启转发（Claude App）/),
    ).toBeInTheDocument();
    expect(screen.queryByText(/暂不支持转发/)).toBeNull();
  });

  it("开启转发后提示要重启 Desktop，5 秒后自己消失", async () => {
    // Desktop 只在启动时读 profile。这句话做成提示框而不是常驻在按钮下面——
    // 常驻的话 90% 的时间都是噪音。
    seedActivePlan();
    renderDock("claude-desktop");

    await userEvent.click(await screen.findByText(/^开启转发/));

    await waitFor(() =>
      expect(toasts.success).toHaveBeenCalledWith(
        expect.stringContaining("已开启转发"),
        expect.objectContaining({
          description: "需要重启 Claude App 才生效",
          duration: 5000,
        }),
      ),
    );
  });

  it("结束转发后同样提示重启", async () => {
    // 撤掉网关配置一样要重启才生效。
    seedActivePlan();
    vi.mocked(providersApi.isForwarding).mockResolvedValue(true);
    renderDock("claude-desktop");

    await userEvent.click(await screen.findByText(/^结束转发/));

    await waitFor(() =>
      expect(toasts.success).toHaveBeenCalledWith(
        expect.stringContaining("已结束转发"),
        expect.objectContaining({
          description: "需要重启 Claude App 才生效",
          duration: 5000,
        }),
      ),
    );
  });

  it("按钮下面不再常驻那句重启说明", async () => {
    seedActivePlan();
    renderDock("claude-desktop");
    await screen.findByText(/^开启转发（Claude App）/);
    expect(screen.queryByText(/需要重启 Claude App 才生效/)).toBeNull();
  });

  it("Claude 的转发提示里没有 Desktop 的重启说明", async () => {
    seedActivePlan();
    renderDock("claude");

    await userEvent.click(await screen.findByText(/^开启转发/));

    await waitFor(() => expect(toasts.success).toHaveBeenCalled());
    const [, options] = toasts.success.mock.calls.at(-1)!;
    expect(options?.description).toBeUndefined();
  });

  it("其它不可转发的 app 仍然说「暂不支持转发」", async () => {
    seedActivePlan();
    renderDock("gemini");
    expect(await screen.findByText(/暂不支持转发/)).toBeInTheDocument();
  });

  it("不再有「只改 X 的配置」那行", async () => {
    // 每个 tab 下面那句说明已按要求去掉。
    seedActivePlan();
    renderDock("claude");
    await screen.findByText(/^开启转发（Claude Code）/);
    expect(screen.queryByText(/其它 CLI 不受影响/)).toBeNull();
  });
});

// 组织成员：额度来自项目，请求只扣当前项目的。盯的是几件事：
// 1. 不是组织成员时界面和以前一模一样；
// 2. 老网关下组织成员看不到个人套餐，界面上没有金额；购买、兑换码入口照常
//    （llm_gateway#855 起组织成员可以买个人套餐），老网关回 409 时说清楚；
// 3. 切换只跟服务端确认过的结果走，失败时说清楚、不乱改当前项目；
// 4. 组织成员开转发不会被「请先购买会员」挡住。
function orgFixture(
  patch: Partial<gateway.GatewayOrganization> = {},
): gateway.GatewayOrganization {
  return {
    organization: { name: "Acme AI 研发中心" },
    current_project_id: "prj_core",
    projects: [
      {
        id: "prj_core",
        name: "核心模型",
        has_allowance: true,
        five_hour: { used_percent: 41, resets_at: "2026-10-16T10:00:00Z" },
        week: { used_percent: 8, resets_at: "2026-10-20T13:15:00Z" },
      },
      {
        id: "prj_app",
        name: "应用平台",
        has_allowance: true,
        five_hour: { used_percent: 93, resets_at: "2026-10-16T08:00:00Z" },
        week: { used_percent: 62, resets_at: "2026-10-18T13:15:00Z" },
      },
      {
        id: "prj_design",
        name: "设计稿生成",
        has_allowance: false,
        five_hour: null,
        week: null,
      },
    ],
    ...patch,
  };
}

// /api/oauth/usage 对组织成员按当前项目算：数字跟着 current_project_id 走。
const PROJECT_USAGE: Record<string, gateway.GatewayUsage> = {
  prj_core: {
    five_hour: { utilization: 41, resets_at: "2026-10-16T10:00:00Z" },
    seven_day: { utilization: 8, resets_at: "2026-10-20T13:15:00Z" },
    model_caps: [
      {
        id: "fable",
        label: "Fable",
        match: "fable",
        share_bps: 5000,
        five_hour: {
          utilization: 12,
          cap_micros: 1,
          charged_micros: 0,
        },
        seven_day: null,
      },
    ],
  },
  prj_app: {
    five_hour: { utilization: 93, resets_at: "2026-10-16T08:00:00Z" },
    seven_day: { utilization: 62, resets_at: "2026-10-18T13:15:00Z" },
  },
};

function mockProjectUsage(current: () => string) {
  return vi
    .spyOn(gateway, "fetchGatewayUsage")
    .mockImplementation(async () => PROJECT_USAGE[current()]);
}

function mockOrg(org: gateway.GatewayOrganization | null = orgFixture()) {
  return vi.spyOn(gateway, "fetchGatewayOrganization").mockResolvedValue(org);
}

const projectRow = () =>
  screen.findByRole("button", { name: /Acme AI 研发中心/ });

function referralFixture(
  patch: Partial<gateway.GatewayReferral> = {},
): gateway.GatewayReferral {
  return {
    code: "K7MQ2XPA",
    disabled: false,
    rebate_bps: 1000,
    first_order_discount_bps: 1000,
    rules: "好友用你的邀请码注册，首单立减 10%；好友每次付款，你得 10% 返现",
    invited_count: 3,
    earned_micros: 4_200_000,
    balance_micros: 1_500_000,
    ...patch,
  };
}

describe("LlmGatewaySubscriptionDock 邀请好友", () => {
  it("开着：码、服务端写的规则和三个总数", async () => {
    seedActivePlan();
    vi.spyOn(gateway, "fetchGatewayReferral").mockResolvedValue(
      referralFixture(),
    );
    renderDock();

    expect(await screen.findByText("K7MQ2XPA")).toBeInTheDocument();
    expect(screen.getByText(/首单立减 10%/)).toBeInTheDocument();
    expect(screen.getByText("3 人")).toBeInTheDocument();
    expect(screen.getByText("$4.20")).toBeInTheDocument();
    expect(screen.getByText("$1.50")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "复制" })).toBeInTheDocument();
  });

  it("停用：码标已停用，没有复制", async () => {
    seedActivePlan();
    vi.spyOn(gateway, "fetchGatewayReferral").mockResolvedValue(
      referralFixture({ disabled: true }),
    );
    renderDock();

    expect(await screen.findByText("K7MQ2XPA")).toBeInTheDocument();
    expect(screen.getByText("已停用")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "复制" })).toBeNull();
  });

  it("没开（或老网关）：整块不显示", async () => {
    seedActivePlan();
    renderDock();

    expect(await screen.findByText("购买套餐")).toBeInTheDocument();
    await waitFor(() =>
      expect(gateway.fetchGatewayReferral).toHaveBeenCalled(),
    );
    expect(screen.queryByText("邀请好友")).toBeNull();
  });

  it("组织成员不显示", async () => {
    seedActivePlan();
    mockOrg();
    vi.spyOn(gateway, "fetchGatewayReferral").mockResolvedValue(
      referralFixture(),
    );
    renderDock();

    expect(await projectRow()).toBeInTheDocument();
    await waitFor(() =>
      expect(gateway.fetchGatewayReferral).toHaveBeenCalled(),
    );
    expect(screen.queryByText("K7MQ2XPA")).toBeNull();
  });
});

describe("LlmGatewaySubscriptionDock 组织项目", () => {
  it("不是组织成员：没有项目界面，套餐和购买照旧", async () => {
    seedActivePlan();
    renderDock();

    expect(await screen.findByText("购买套餐")).toBeInTheDocument();
    await waitFor(() =>
      expect(gateway.fetchGatewayOrganization).toHaveBeenCalled(),
    );
    expect(screen.queryByText("组织项目")).toBeNull();
    expect(screen.getByText("使用兑换码")).toBeInTheDocument();
  });

  it("组织成员：套餐名是组织 · 项目，用量（含按模型拆分）是当前项目的，没有金额，购买入口照常", async () => {
    seedActivePlan();
    mockOrg();
    mockProjectUsage(() => "prj_core");
    renderDock();

    expect(await projectRow()).toHaveTextContent("核心模型");
    expect(await screen.findByText("用量 · 核心模型")).toBeInTheDocument();
    expect(screen.getByText("41.0%")).toBeInTheDocument();
    // 按模型的份额默认折叠，点开才看得到每一条。
    await userEvent.click(screen.getByRole("button", { name: /份额/ }));
    expect(screen.getByText("12.0%")).toBeInTheDocument();
    expect(
      screen.getByTitle("Acme AI 研发中心 · 核心模型"),
    ).toBeInTheDocument();
    // 组织成员也能买个人套餐（llm_gateway#855），入口不藏。
    expect(screen.getByText("购买套餐")).toBeInTheDocument();
    expect(screen.getByText("使用兑换码")).toBeInTheDocument();
    // 老网关不返回 personal：没有「我的套餐」，也没有来源切换。
    expect(screen.queryByText("我的套餐")).toBeNull();
    expect(screen.queryByText("额度来源")).toBeNull();
    expect(document.body.textContent).not.toMatch(/\$/);
  });

  it("缓存里是组织成员时，首屏就是项目界面", async () => {
    seedActivePlan();
    gateway.saveGatewayOrgCache(orgFixture());
    // 请求还没回来。
    vi.spyOn(gateway, "fetchGatewayOrganization").mockReturnValue(
      new Promise(() => {}),
    );
    renderDock();

    expect(await projectRow()).toHaveTextContent("核心模型");
    expect(
      screen.getByTitle("Acme AI 研发中心 · 核心模型"),
    ).toBeInTheDocument();
  });

  it("网络错误时保留缓存，不把组织成员当成个人用户", async () => {
    seedActivePlan();
    gateway.saveGatewayOrgCache(orgFixture());
    vi.spyOn(gateway, "fetchGatewayOrganization").mockRejectedValue(
      new TypeError("Failed to fetch"),
    );
    renderDock();

    await waitFor(() =>
      expect(gateway.fetchGatewayOrganization).toHaveBeenCalled(),
    );
    expect(await projectRow()).toHaveTextContent("核心模型");
    expect(
      screen.getByTitle("Acme AI 研发中心 · 核心模型"),
    ).toBeInTheDocument();
  });

  it("切换项目：PUT 成功后重读订阅与用量，回账号屏显示新项目的数字", async () => {
    seedActivePlan();
    mockOrg();
    let current = "prj_core";
    mockProjectUsage(() => current);
    const fetchSub = vi
      .spyOn(gateway, "fetchGatewaySubscription")
      .mockResolvedValue(serverSaysActive());
    const put = vi
      .spyOn(gateway, "switchGatewayProject")
      .mockImplementation(async (id) => {
        current = id;
        return { current_project_id: id };
      });
    renderDock();

    await userEvent.click(await projectRow());
    expect(await screen.findByText("切换项目")).toBeInTheDocument();
    // 列表里是全部项目及各自的百分比。
    expect(screen.getByText("93%")).toBeInTheDocument();
    expect(screen.getByText("这个项目没有给你分配额度")).toBeInTheDocument();

    // 服务端此后返回新的当前项目。
    mockOrg(orgFixture({ current_project_id: "prj_app" }));
    await userEvent.click(screen.getByRole("button", { name: /应用平台/ }));

    await waitFor(() => expect(put).toHaveBeenCalledWith("prj_app"));
    await waitFor(() =>
      expect(toasts.success).toHaveBeenCalledWith("已切换到「应用平台」"),
    );
    // /v1/subscription 的 active 按当前项目算，切完要重读。
    expect(fetchSub).toHaveBeenCalled();
    expect(await screen.findByText("用量 · 应用平台")).toBeInTheDocument();
    expect(screen.getByText("93.0%")).toBeInTheDocument();
  });

  it("切换 403：提示已不在该项目，并重拉列表", async () => {
    seedActivePlan();
    const fetchOrg = mockOrg();
    vi.spyOn(gateway, "switchGatewayProject").mockRejectedValue(
      new GatewayApiError(403, "project_forbidden"),
    );
    renderDock();

    await userEvent.click(await projectRow());
    await screen.findByText("切换项目");
    const callsBefore = fetchOrg.mock.calls.length;
    await userEvent.click(screen.getByRole("button", { name: /应用平台/ }));

    expect(
      await screen.findByText("你已不在「应用平台」这个项目里，列表已刷新"),
    ).toBeInTheDocument();
    expect(toasts.error).toHaveBeenCalledWith("切换失败：没有这个项目的权限");
    await waitFor(() =>
      expect(fetchOrg.mock.calls.length).toBeGreaterThan(callsBefore),
    );
    // 还停在切换屏，当前项目没变。
    expect(screen.getByText("切换项目")).toBeInTheDocument();
  });

  it("切换网络错误：提示重试，当前项目不变", async () => {
    seedActivePlan();
    mockOrg();
    vi.spyOn(gateway, "switchGatewayProject").mockRejectedValue(
      new TypeError("Failed to fetch"),
    );
    renderDock();

    await userEvent.click(await projectRow());
    await screen.findByText("切换项目");
    await userEvent.click(screen.getByRole("button", { name: /应用平台/ }));

    expect(
      await screen.findByText("切换失败，请检查网络后重试；当前项目没有变化"),
    ).toBeInTheDocument();
    expect(toasts.success).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: /核心模型/ })).toHaveAttribute(
      "aria-current",
      "true",
    );
  });

  it("当前项目没有额度：提示切换，点按钮进切换屏", async () => {
    seedActivePlan();
    mockOrg(orgFixture({ current_project_id: "prj_design" }));
    renderDock();

    expect(
      await screen.findByText(
        "「设计稿生成」这个项目没有给你分配额度，可以切换到其他项目。",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/^用量/)).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "切换项目" }));
    expect(
      await screen.findByText(/切换后，之后的请求从所选项目的额度里扣/),
    ).toBeInTheDocument();
  });

  it("还没有加入项目：提示联系管理员", async () => {
    seedActivePlan();
    mockOrg(orgFixture({ current_project_id: null, projects: [] }));
    renderDock();

    expect(
      await screen.findByText(/还没有加入项目，请联系组织管理员/),
    ).toBeInTheDocument();
    expect(await projectRow()).toBeDisabled();
  });

  it("组织成员当前项目有额度（active=true）：直接开启转发，不额外请求组织信息", async () => {
    seedActivePlan();
    const fetchOrg = mockOrg();
    renderDock();

    await projectRow();
    await waitFor(() => expect(fetchOrg).toHaveBeenCalled());
    const callsBefore = fetchOrg.mock.calls.length;
    await userEvent.click(await startButton());

    await waitFor(() =>
      expect(providersApi.startForwarding).toHaveBeenCalled(),
    );
    expect(fetchOrg.mock.calls.length).toBe(callsBefore);
  });

  it("组织成员所有项目都没额度：提示联系管理员，停在账号屏", async () => {
    seedLoggedOutOfPlan();
    mockOrg(
      orgFixture({
        current_project_id: "prj_design",
        projects: orgFixture().projects.map((p) => ({
          ...p,
          has_allowance: false,
        })),
      }),
    );
    vi.spyOn(gateway, "fetchGatewaySubscription").mockResolvedValue({
      subscription: { active: false, tier: "enterprise" },
    });
    renderDock();

    expect(
      await screen.findByText("你所在的项目都没有额度，请联系组织管理员。"),
    ).toBeInTheDocument();
    // 没有可换的项目，提示里不给「切换项目」按钮。
    expect(screen.queryByRole("button", { name: "切换项目" })).toBeNull();
    await userEvent.click(await startButton());

    await waitFor(() =>
      expect(toasts.info).toHaveBeenCalledWith(
        "你所在的项目都没有额度，请联系组织管理员",
      ),
    );
    expect(
      screen.queryByText(/切换后，之后的请求从所选项目的额度里扣/),
    ).toBeNull();
    expect(screen.getByText("我的账号")).toBeInTheDocument();
    expect(providersApi.startForwarding).not.toHaveBeenCalled();
    expect(toasts.info).not.toHaveBeenCalledWith("请先购买会员再开启转发");
  });

  it("组织成员 current_project_id=null：提示还没有加入项目", async () => {
    seedLoggedOutOfPlan();
    mockOrg(orgFixture({ current_project_id: null }));
    vi.spyOn(gateway, "fetchGatewaySubscription").mockResolvedValue({
      subscription: { active: false, tier: "enterprise" },
    });
    renderDock();

    await projectRow();
    await userEvent.click(await startButton());

    await waitFor(() =>
      expect(toasts.info).toHaveBeenCalledWith(
        "还没有加入项目，请联系组织管理员",
      ),
    );
    expect(providersApi.startForwarding).not.toHaveBeenCalled();
    expect(gateway.fetchPlanCatalog).not.toHaveBeenCalled();
  });

  it("组织成员 /v1/subscription 网络失败：提示网络错误，不提购买", async () => {
    seedLoggedOutOfPlan();
    mockOrg();
    vi.spyOn(gateway, "fetchGatewaySubscription").mockRejectedValue(
      new TypeError("Failed to fetch"),
    );
    renderDock();

    await projectRow();
    await userEvent.click(await startButton());

    await waitFor(() =>
      expect(toasts.error).toHaveBeenCalledWith(
        "无法确认套餐状态，请检查网络后重试",
      ),
    );
    expect(toasts.info).not.toHaveBeenCalledWith("请先购买会员再开启转发");
    expect(providersApi.startForwarding).not.toHaveBeenCalled();
  });

  it("组织成员 active=false：提示切换项目并打开切换屏，不提购买", async () => {
    seedLoggedOutOfPlan();
    mockOrg(orgFixture({ current_project_id: "prj_design" }));
    vi.spyOn(gateway, "fetchGatewaySubscription").mockResolvedValue({
      subscription: { active: false, tier: "enterprise" },
    });
    const catalog = vi.mocked(gateway.fetchPlanCatalog);
    catalog.mockClear();
    renderDock();

    await projectRow();
    await userEvent.click(await startButton());

    await waitFor(() =>
      expect(toasts.info).toHaveBeenCalledWith(
        "当前项目没有额度，请切换到其他项目或联系组织管理员",
      ),
    );
    expect(
      await screen.findByText(/切换后，之后的请求从所选项目的额度里扣/),
    ).toBeInTheDocument();
    expect(providersApi.startForwarding).not.toHaveBeenCalled();
    expect(toasts.info).not.toHaveBeenCalledWith("请先购买会员再开启转发");
    expect(catalog).not.toHaveBeenCalled();
  });

  it("缓存还以为不是组织成员、服务端说是且没有项目：提示联系管理员，不进购买屏", async () => {
    seedLoggedOutOfPlan();
    vi.spyOn(gateway, "fetchGatewaySubscription").mockResolvedValue({
      subscription: { active: false, tier: "enterprise" },
    });
    // 首次（打开面板）还是 404，点转发时才发现是组织成员。
    vi.spyOn(gateway, "fetchGatewayOrganization")
      .mockResolvedValueOnce(null)
      .mockResolvedValue(
        orgFixture({ current_project_id: null, projects: [] }),
      );
    renderDock();

    await waitFor(() =>
      expect(gateway.fetchGatewayOrganization).toHaveBeenCalled(),
    );
    await userEvent.click(await startButton());

    await waitFor(() =>
      expect(toasts.info).toHaveBeenCalledWith(
        "还没有加入项目，请联系组织管理员",
      ),
    );
    expect(toasts.info).not.toHaveBeenCalledWith("请先购买会员再开启转发");
    // 没进购买屏：进购买屏会拉一次目录。
    expect(gateway.fetchPlanCatalog).not.toHaveBeenCalled();
    expect(providersApi.startForwarding).not.toHaveBeenCalled();
  });

  it("老网关下单回 409 organization_member：提示网关不支持，回账号屏并重读组织信息", async () => {
    seedActivePlan();
    vi.spyOn(gateway, "fetchGatewaySubscription").mockResolvedValue(
      serverSaysActive(),
    );
    vi.spyOn(gateway, "createPlanOrder").mockRejectedValue(
      new GatewayApiError(409, "organization_member"),
    );
    renderDock();

    await userEvent.click(await screen.findByText("购买套餐"));
    await userEvent.click(await screen.findByText("$100"));
    mockQuote({ action: "upgrade_now" });
    await userEvent.click(await screen.findByText(/^下一步/));
    const fetchOrg = mockOrg();
    await userEvent.click(await screen.findByText(/^微信支付/));

    await waitFor(() =>
      expect(toasts.info).toHaveBeenCalledWith(
        "当前网关暂不支持组织成员购买个人套餐，请联系组织管理员",
      ),
    );
    await waitFor(() => expect(fetchOrg).toHaveBeenCalled());
    expect(await projectRow()).toHaveTextContent("核心模型");
    expect(toasts.error).not.toHaveBeenCalled();
  });

  it("下单被 403 orders_closed 打回：提示暂停购买", async () => {
    seedActivePlan();
    vi.spyOn(gateway, "fetchGatewaySubscription").mockResolvedValue(
      serverSaysActive(),
    );
    vi.spyOn(gateway, "createPlanOrder").mockRejectedValue(
      new GatewayApiError(403, "orders_closed"),
    );
    renderDock();

    await userEvent.click(await screen.findByText("购买套餐"));
    await userEvent.click(await screen.findByText("$100"));
    mockQuote({ action: "upgrade_now" });
    await userEvent.click(await screen.findByText(/^下一步/));
    await userEvent.click(await screen.findByText(/^微信支付/));

    await waitFor(() =>
      expect(toasts.error).toHaveBeenCalledWith("暂停购买，请稍后再来"),
    );
  });

  it("老网关兑换回 409 organization_member：提示网关不支持，回账号屏", async () => {
    seedActivePlan();
    vi.spyOn(gateway, "redeemPromoCode").mockRejectedValue(
      new GatewayApiError(409, "organization_member"),
    );
    renderDock();

    await userEvent.click(await screen.findByText("使用兑换码"));
    await userEvent.type(
      await screen.findByPlaceholderText("ABCDE-FGHJK"),
      "ABCDE-FGHJK",
    );
    const fetchOrg = mockOrg();
    await userEvent.click(screen.getByRole("button", { name: "兑换" }));

    await waitFor(() =>
      expect(toasts.info).toHaveBeenCalledWith(
        "当前网关暂不支持组织成员使用兑换码，请联系组织管理员",
      ),
    );
    await waitFor(() => expect(fetchOrg).toHaveBeenCalled());
    expect(await projectRow()).toHaveTextContent("核心模型");
    // 不把原始错误码弹给用户。
    expect(toasts.error).not.toHaveBeenCalled();
  });

  it("老网关报价回 409 organization_member：提示网关不支持，回账号屏，入口不藏", async () => {
    seedActivePlan();
    vi.spyOn(gateway, "fetchGatewaySubscription").mockResolvedValue(
      serverSaysActive(),
    );
    vi.spyOn(gateway, "fetchPlanQuote").mockRejectedValue(
      new GatewayApiError(409, "organization_member"),
    );
    renderDock();

    await userEvent.click(await screen.findByText("购买套餐"));
    await userEvent.click(await screen.findByText("$100"));
    // 服务端此后说是组织成员。
    mockOrg();
    await userEvent.click(await screen.findByText(/^下一步/));

    await waitFor(() =>
      expect(toasts.info).toHaveBeenCalledWith(
        "当前网关暂不支持组织成员购买个人套餐，请联系组织管理员",
      ),
    );
    expect(await projectRow()).toHaveTextContent("核心模型");
    expect(screen.getByText("购买套餐")).toBeInTheDocument();
  });

  it("窗口回到前台时重读组织信息", async () => {
    seedActivePlan();
    const fetchOrg = mockOrg();
    renderDock();

    await projectRow();
    const callsBefore = fetchOrg.mock.calls.length;
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() =>
      expect(fetchOrg.mock.calls.length).toBeGreaterThan(callsBefore),
    );
  });

  it("登出清掉组织缓存", async () => {
    seedActivePlan();
    mockOrg();
    renderDock();

    await projectRow();
    expect(gateway.loadGatewayOrgCache()?.org).not.toBeNull();
    await userEvent.click(await screen.findByText("登出"));

    await waitFor(() => expect(gateway.loadGatewayOrgCache()).toBeNull());
  });
});

// 双来源（llm_gateway#858）：组织成员同时持有组织和个人两份额度，选扣哪一份。
// 个人用户和老网关看不到任何变化（上面那组 case 盯着）。
function dualOrgFixture(
  patch: Partial<gateway.GatewayOrganization> = {},
): gateway.GatewayOrganization {
  return orgFixture({
    current_source: "organization",
    effective_source: "organization",
    organization_unavailable: null,
    personal: {
      has_allowance: true,
      five_hour: { used_percent: 12.5, resets_at: "2026-10-16T10:00:00Z" },
      week: { used_percent: 3, resets_at: "2026-10-20T13:15:00Z" },
    },
    ...patch,
  });
}

function personalPlan(): gateway.GatewaySubscriptionPlan {
  return {
    grant_id: "g_personal",
    tier: "pro",
    label: "$100",
    role: "subscription",
    usage_micros_per_5h: 1,
    usage_micros_per_week: 1,
    valid_from: "2026-01-01T00:00:00Z",
    valid_until: "2099-01-01T00:00:00Z",
  };
}

// 组织成员的 /v1/subscription：顶层是此刻扣的那份，另外带两份各自的状态。
function seedDualSubscription(
  patch: Partial<gateway.GatewaySubscriptionStatus> = {},
) {
  seedActivePlan();
  const login = JSON.parse(localStorage.getItem(LOGIN_KEY)!);
  login.subscription = {
    active: true,
    tier: "enterprise",
    current_source: "organization",
    effective_source: "organization",
    organization: { active: true, tier: "enterprise" },
    personal: { active: true, tier: "pro", plans: [personalPlan()] },
    ...patch,
  } satisfies gateway.GatewaySubscriptionStatus;
  localStorage.setItem(LOGIN_KEY, JSON.stringify(login));
  vi.spyOn(gateway, "fetchGatewaySubscription").mockResolvedValue({
    subscription: login.subscription,
    user: serverSaysActive().user,
  });
}

const sourceCard = (name: RegExp) => screen.findByRole("radio", { name });

describe("LlmGatewaySubscriptionDock 双来源", () => {
  it("个人用户没有来源切换", async () => {
    seedActivePlan();
    renderDock();

    expect(await screen.findByText("购买套餐")).toBeInTheDocument();
    await waitFor(() =>
      expect(gateway.fetchGatewayOrganization).toHaveBeenCalled(),
    );
    expect(screen.queryByText("额度来源")).toBeNull();
    expect(screen.queryByRole("radio")).toBeNull();
  });

  it("组织成员：两份额度各一张卡，各自的 5 小时和 7 天；个人套餐和购买入口都在", async () => {
    seedDualSubscription();
    mockOrg(dualOrgFixture());
    renderDock();

    const orgCard = await sourceCard(/组织额度/);
    const personalCard = await sourceCard(/个人额度/);
    expect(orgCard).toHaveAttribute("aria-checked", "true");
    expect(orgCard).toHaveTextContent("核心模型");
    expect(orgCard).toHaveTextContent("41%");
    expect(orgCard).toHaveTextContent("8%");
    expect(personalCard).toHaveAttribute("aria-checked", "false");
    expect(personalCard).toHaveTextContent("12.5%");
    expect(personalCard).toHaveTextContent("3%");
    // 个人套餐来自 subscription.personal，不是顶层（顶层此刻是组织那份）。
    expect(screen.getByText("我的套餐")).toBeInTheDocument();
    expect(screen.getByText("购买套餐")).toBeInTheDocument();
    expect(screen.getByText("使用兑换码")).toBeInTheDocument();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("点个人额度卡：PUT source=personal，重读组织与订阅", async () => {
    seedDualSubscription();
    mockOrg(dualOrgFixture());
    const put = vi.spyOn(gateway, "switchGatewaySource").mockResolvedValue({
      current_project_id: "prj_core",
      current_source: "personal",
    });
    renderDock();

    const personalCard = await sourceCard(/个人额度/);
    // 服务端此后说扣的是个人。
    const fetchOrg = mockOrg(
      dualOrgFixture({
        current_source: "personal",
        effective_source: "personal",
      }),
    );
    fetchOrg.mockClear();
    const fetchSub = vi.mocked(gateway.fetchGatewaySubscription);
    fetchSub.mockClear();
    await userEvent.click(personalCard);

    await waitFor(() => expect(put).toHaveBeenCalledWith("personal"));
    await waitFor(() =>
      expect(toasts.success).toHaveBeenCalledWith("已切换到个人额度"),
    );
    // effective_source 只有服务端知道：组织信息和订阅都要重读。
    expect(fetchOrg).toHaveBeenCalled();
    expect(fetchSub).toHaveBeenCalled();
    await waitFor(async () =>
      expect(await sourceCard(/个人额度/)).toHaveAttribute(
        "aria-checked",
        "true",
      ),
    );
    // 项目没变，只是来源换了：外面那一行仍写着项目。
    expect(await projectRow()).toHaveTextContent("核心模型");
  });

  it("组织额度不可用、网关自动用个人：提示原因", async () => {
    seedDualSubscription({ effective_source: "personal" });
    mockOrg(
      dualOrgFixture({
        effective_source: "personal",
        organization_unavailable: "pool_lapsed",
      }),
    );
    renderDock();

    expect(
      await screen.findByText(
        "组织额度暂不可用（组织的额度已到期），正在使用个人套餐",
      ),
    ).toBeInTheDocument();
    // 组织那张卡仍是「已选」，个人那张标「使用中」。
    expect(await sourceCard(/组织额度/)).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(await sourceCard(/个人额度/)).toHaveTextContent("使用中");
  });

  it("组织额度用完、有个人套餐：给「切换到个人额度」，点了就切", async () => {
    seedDualSubscription();
    const exhausted = dualOrgFixture();
    exhausted.projects[0].week = {
      used_percent: 100,
      resets_at: "2026-10-20T13:15:00Z",
    };
    mockOrg(exhausted);
    const put = vi.spyOn(gateway, "switchGatewaySource").mockResolvedValue({
      current_project_id: "prj_core",
      current_source: "personal",
    });
    renderDock();

    expect(
      await screen.findByText(
        "「核心模型」的本周额度已用完，可以切换到个人额度继续使用。",
      ),
    ).toBeInTheDocument();
    await userEvent.click(
      screen.getByRole("button", { name: "切换到个人额度" }),
    );
    await waitFor(() => expect(put).toHaveBeenCalledWith("personal"));
  });

  it("组织额度用完、没有个人套餐：给购买，不给切换", async () => {
    seedDualSubscription({ personal: { active: false } });
    const exhausted = dualOrgFixture({
      personal: { has_allowance: false, five_hour: null, week: null },
    });
    exhausted.projects[0].five_hour = { used_percent: 100 };
    mockOrg(exhausted);
    renderDock();

    const notice = await screen.findByRole("status");
    expect(notice).toHaveTextContent(
      "「核心模型」的5 小时额度已用完，可以购买个人套餐继续使用。",
    );
    expect(screen.queryByRole("button", { name: "切换到个人额度" })).toBeNull();
    expect(notice.querySelector("button")).toHaveTextContent("购买套餐");
  });

  it("选了个人却没有个人套餐：给切回组织", async () => {
    seedDualSubscription({
      active: false,
      current_source: "personal",
      effective_source: "personal",
      personal: { active: false },
    });
    mockOrg(
      dualOrgFixture({
        current_source: "personal",
        effective_source: "personal",
        personal: { has_allowance: false, five_hour: null, week: null },
      }),
    );
    const put = vi.spyOn(gateway, "switchGatewaySource").mockResolvedValue({
      current_project_id: "prj_core",
      current_source: "organization",
    });
    renderDock();

    expect(
      await screen.findByText(
        "你选了个人额度，但还没有个人套餐。可以切回组织额度，或购买套餐。",
      ),
    ).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "切回组织额度" }));
    await waitFor(() => expect(put).toHaveBeenCalledWith("organization"));
    await waitFor(() =>
      expect(toasts.success).toHaveBeenCalledWith("已切换到组织额度"),
    );
  });

  it("选了个人却没有个人套餐，点开启转发：提示切回组织，不推去购买", async () => {
    seedDualSubscription({
      active: false,
      current_source: "personal",
      effective_source: "personal",
      personal: { active: false },
    });
    vi.mocked(gateway.fetchGatewaySubscription).mockResolvedValue({
      subscription: {
        active: false,
        current_source: "personal",
        effective_source: "personal",
        personal: { active: false },
      },
      user: serverSaysActive().user,
    });
    mockOrg(
      dualOrgFixture({
        current_source: "personal",
        effective_source: "personal",
        personal: { has_allowance: false, five_hour: null, week: null },
      }),
    );
    renderDock();

    await sourceCard(/个人额度/);
    await userEvent.click(await startButton());

    await waitFor(() =>
      expect(toasts.info).toHaveBeenCalledWith(
        "你选了个人额度，但还没有个人套餐。可以切回组织额度，或购买套餐。",
      ),
    );
    expect(providersApi.startForwarding).not.toHaveBeenCalled();
    expect(screen.getByText("我的账号")).toBeInTheDocument();
  });

  it("切换屏最上面有「个人额度」，选项目切回组织", async () => {
    seedDualSubscription({ effective_source: "personal" });
    mockOrg(
      dualOrgFixture({
        current_source: "personal",
        effective_source: "personal",
      }),
    );
    const putProject = vi
      .spyOn(gateway, "switchGatewayProject")
      .mockResolvedValue({
        current_project_id: "prj_core",
        current_source: "organization",
      });
    renderDock();

    await userEvent.click(await projectRow());
    await screen.findByText("切换项目");
    // 选的是个人：个人那一项是「当前」，原来的项目可以点（点了就切回组织）。
    const personal = screen.getByRole("button", { name: /^个人额度/ });
    expect(personal).toHaveAttribute("aria-current", "true");
    const core = screen.getByRole("button", { name: /核心模型/ });
    expect(core).not.toBeDisabled();
    await userEvent.click(core);
    await waitFor(() => expect(putProject).toHaveBeenCalledWith("prj_core"));
  });
});

// 简洁模式：转发开关在主界面的卡片上，卡片只派发事件，流程仍由面板执行。
// 关键是 app 由卡片点名，而不是取当前 tab。
describe("LlmGatewaySubscriptionDock 简洁模式", () => {
  beforeEach(() => {
    vi.mocked(settingsApi.get).mockResolvedValue({
      showInTray: true,
      minimizeToTrayOnClose: true,
      advancedMode: false,
    });
  });

  it("面板里不再有转发按钮", async () => {
    seedActivePlan();
    renderDock("claude");

    expect(await screen.findByText(/在主界面点应用即可开启转发/)).toBeVisible();
    expect(screen.queryByText(/^开启转发/)).toBeNull();
  });

  it("面板挂着时接住请求，卸载后不再接", async () => {
    seedActivePlan();
    const view = renderDock("claude");
    await screen.findByText(/在主界面点应用即可开启转发/);

    let handled = false;
    act(() => {
      handled = requestToggleForwarding("codex");
    });
    expect(handled).toBe(true);

    view.unmount();
    expect(requestToggleForwarding("codex")).toBe(false);
  });

  it("卡片点名的 app 才被转发，与当前 tab 无关", async () => {
    seedActivePlan();
    renderDock("claude");
    await screen.findByText(/在主界面点应用即可开启转发/);

    act(() => requestToggleForwarding("codex"));

    await waitFor(() =>
      expect(providersApi.startForwarding).toHaveBeenCalledTimes(1),
    );
    expect(providersApi.startForwarding).toHaveBeenCalledWith(
      expect.anything(),
      "codex",
      expect.any(String),
      expect.any(String),
    );
  });

  it("已在转发的 app 再点一次是结束转发", async () => {
    seedActivePlan();
    vi.mocked(providersApi.isForwarding).mockImplementation(
      async (app) => app === "codex",
    );
    renderDock("claude");
    expect(await screen.findByText("转发中 · Codex")).toBeVisible();

    act(() => requestToggleForwarding("codex"));

    await waitFor(() =>
      expect(providersApi.stopForwarding).toHaveBeenCalledWith("codex"),
    );
    expect(providersApi.startForwarding).not.toHaveBeenCalled();
  });

  it("没登录时把面板弹出来停在登录屏", async () => {
    renderDock("claude");
    expect(screen.queryByText("登录 llm_gateway")).toBeNull();

    act(() => requestToggleForwarding("claude"));

    expect(await screen.findByText("登录 llm_gateway")).toBeVisible();
    expect(toasts.info).toHaveBeenCalledWith("请先登录 llm_gateway");
    expect(providersApi.startForwarding).not.toHaveBeenCalled();
  });

  it("没套餐时把面板弹出来进购买屏", async () => {
    seedLoggedOutOfPlan();
    localStorage.setItem(DOCK_OPEN_KEY, "0");
    vi.spyOn(gateway, "fetchGatewaySubscription").mockResolvedValue({
      ...serverSaysActive(),
      subscription: { active: false },
    });
    renderDock("claude");

    act(() => requestToggleForwarding("claude"));

    expect(await screen.findByText("购买套餐")).toBeVisible();
    expect(providersApi.startForwarding).not.toHaveBeenCalled();
  });

  it("内嵌时购买及以下默认折叠，点开才出现", async () => {
    seedActivePlan();
    render(
      <QueryClientProvider client={createTestQueryClient()}>
        <ActiveAppProvider initialApp="claude">
          <LlmGatewaySubscriptionDock inline />
        </ActiveAppProvider>
      </QueryClientProvider>,
    );

    await userEvent.click(await screen.findByText("套餐与账号"));

    expect(await screen.findByText("购买套餐")).toBeVisible();
    expect(screen.getByText("登出")).toBeVisible();
    expect(screen.queryByTitle("收起")).toBeNull();
  });

  it("内嵌时折叠前看不到购买和登出", async () => {
    seedActivePlan();
    render(
      <QueryClientProvider client={createTestQueryClient()}>
        <ActiveAppProvider initialApp="claude">
          <LlmGatewaySubscriptionDock inline />
        </ActiveAppProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText("套餐与账号")).toBeVisible();
    expect(screen.queryByText("购买套餐")).toBeNull();
    expect(screen.queryByText("登出")).toBeNull();
  });

  it("token 刷新同步每个在转发的 app，不只是当前 tab", async () => {
    seedActivePlan();
    vi.spyOn(providersApi, "refreshForwardingCredentials").mockResolvedValue(
      undefined as never,
    );
    vi.mocked(providersApi.getAll).mockResolvedValue({
      "llm-gateway-local": {
        id: "llm-gateway-local",
        name: "LLM Gateway",
        settingsConfig: {},
      },
    } as never);
    vi.mocked(providersApi.isForwarding).mockImplementation(
      async (app) => app === "codex",
    );
    vi.spyOn(gateway, "refreshGatewayToken").mockResolvedValue({
      token_type: "Bearer",
      access_token: "new-access-token",
      refresh_token: "refresh-token",
      expires_in: 3600,
    });

    renderDock("claude");
    await userEvent.click(await screen.findByText("刷新 Auth Token"));

    await waitFor(() =>
      expect(providersApi.refreshForwardingCredentials).toHaveBeenCalledWith(
        "codex",
        expect.any(String),
        expect.any(String),
      ),
    );
  });
});

// Claude App 的模型清单存在网关条目里。换代后老条目要跟着换，但只换没被用户
// 改过的（恰好是某一代默认值的）。
describe("LlmGatewaySubscriptionDock Claude App 默认模型换代", () => {
  const oldEntry = {
    "llm-gateway-local": {
      id: "llm-gateway-local",
      name: "LLM Gateway",
      settingsConfig: { env: { ANTHROPIC_AUTH_TOKEN: "t" } },
      meta: {
        claudeDesktopMode: "direct",
        claudeDesktopModelRoutes: {
          "claude-sonnet-5": { model: "claude-sonnet-5", supports1m: true },
          "claude-opus-5": { model: "claude-opus-5", supports1m: true },
          "claude-haiku-4-5-20251001": { model: "claude-haiku-4-5-20251001" },
        },
      },
    },
  };

  it("没改过的旧默认清单换成当前默认", async () => {
    seedActivePlan();
    vi.mocked(providersApi.getAll).mockResolvedValue(oldEntry as never);

    renderDock("claude-desktop");

    await waitFor(() => expect(providersApi.update).toHaveBeenCalled());
    const [updated, app] = vi.mocked(providersApi.update).mock.calls[0];
    expect(app).toBe("claude-desktop");
    expect(
      Object.keys(updated.meta?.claudeDesktopModelRoutes ?? {}).sort(),
    ).toEqual(["claude-haiku-5-5", "claude-opus-5-5", "claude-sonnet-5-5"]);
    // 其它字段原样保留
    expect(updated.settingsConfig).toEqual(
      oldEntry["llm-gateway-local"].settingsConfig,
    );
    expect(updated.meta?.claudeDesktopMode).toBe("direct");
  });

  it("转发开着时先不动，避免整份重写 live", async () => {
    seedActivePlan();
    vi.mocked(providersApi.getAll).mockResolvedValue(oldEntry as never);
    vi.mocked(providersApi.isForwarding).mockResolvedValue(true);

    renderDock("claude-desktop");

    await waitFor(() => expect(providersApi.getAll).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 50));
    expect(providersApi.update).not.toHaveBeenCalled();
  });

  it("用户改过的清单不动", async () => {
    seedActivePlan();
    const edited = structuredClone(oldEntry);
    (
      edited["llm-gateway-local"].meta.claudeDesktopModelRoutes as Record<
        string,
        { model: string }
      >
    )["claude-fable-5-1"] = { model: "claude-fable-5-1" };
    vi.mocked(providersApi.getAll).mockResolvedValue(edited as never);

    renderDock("claude-desktop");

    await waitFor(() => expect(providersApi.getAll).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 50));
    expect(providersApi.update).not.toHaveBeenCalled();
  });
});

// 服务端按厂商卖（llm_gateway#446）：Claude 和 GPT 是两份独立的订阅，报价和
// 下单必须带 vendor。目录列了 vendors 时购买流程的第一步是选厂商。
describe("LlmGatewaySubscriptionDock 按厂商购买", () => {
  const VENDOR_CATALOG: gateway.GatewayPlanCatalog = {
    ...CATALOG,
    vendors: ["claude", "openai"],
    // Claude 最长一个月（套餐只有 1 个月，加量包 1–3 周或 1 个月），GPT 不限。
    periods: CATALOG.periods.map((p) => ({
      ...p,
      vendors: p.days <= 30 ? ["claude", "openai"] : ["openai"],
    })),
    extra: {
      ...CATALOG.extra,
      requires_plan: true,
      // 老字段是 Claude 那一份，按厂商挑之后不该再被读到。
      eligibility: {
        plan_in_force: true,
        active_paid_packs: 0,
        can_buy: true,
      },
      eligibility_by_vendor: {
        claude: {
          plan_in_force: true,
          active_paid_packs: 0,
          can_buy: true,
        },
        openai: {
          plan_in_force: false,
          active_paid_packs: 0,
          can_buy: false,
          reason: "subscription_required",
        },
      },
    },
  };

  const claudePro = {
    grant_id: "g_claude_pro",
    tier: "pro",
    label: "$100",
    description: "5× Starter 用量",
    role: "subscription",
    vendor: "claude",
    usage_micros_per_5h: 100_000_000,
    usage_micros_per_week: 500_000_000,
    valid_from: "2026-07-01T00:00:00Z",
    valid_until: "2099-01-01T00:00:00Z",
  };

  /** 已登录，手上只有一份绑定 Claude 的 Pro。服务端回读的也是这一份。 */
  function seedClaudeOnly(plans: unknown[] = [claudePro]) {
    seedLoggedOutOfPlan();
    const login = JSON.parse(localStorage.getItem(LOGIN_KEY)!);
    const subscription = {
      active: true,
      tier: "pro",
      valid_until: "2099-01-01T00:00:00Z",
      plans,
    };
    login.subscription = subscription;
    localStorage.setItem(LOGIN_KEY, JSON.stringify(login));
    vi.spyOn(gateway, "fetchGatewaySubscription").mockResolvedValue({
      subscription: subscription as gateway.GatewaySubscriptionStatus,
      user: login.user,
    });
  }

  function mockOrder() {
    return vi.spyOn(gateway, "createPlanOrder").mockResolvedValue({
      order_id: "pay_v",
      code_url: "weixin://wxpay/bizpayurl?pr=vendor",
      plan_id: "pro",
      period: "1m",
      duration_days: 30,
      months: 1,
      amount_credits: 100_000_000,
      amount_cents: 72000,
      exchange_rate: 7.2,
      currency: "CNY",
    } as Awaited<ReturnType<typeof gateway.createPlanOrder>>);
  }

  beforeEach(() => {
    vi.spyOn(gateway, "fetchPlanCatalog").mockResolvedValue(VENDOR_CATALOG);
  });

  it("第一步先选厂商，选了 GPT 之后报价和下单都带 openai", async () => {
    seedClaudeOnly();
    const createOrder = mockOrder();

    renderDock();
    await userEvent.click(await screen.findByText("购买套餐"));

    expect(await screen.findByText("选择要购买的模型")).toBeTruthy();
    // 档位要等选完厂商才出现 —— 同一个 $100 在两家是两份不同的订阅。
    expect(screen.queryByText("$100")).toBeNull();
    // 已经有这一家的档位就说出来：点进去是换档，不是再开一份。
    expect(screen.getByText("当前 $100")).toBeTruthy();

    await userEvent.click(screen.getByText("GPT"));
    expect(await screen.findByText("GPT · 选择套餐 · 微信支付")).toBeTruthy();
    // 手上的 Pro 是 Claude 的，GPT 这边没有东西可换。
    expect(screen.getByText("订阅套餐")).toBeTruthy();
    expect(screen.queryByText("更换 / 续费套餐")).toBeNull();

    await userEvent.click(await screen.findByText("$100"));
    // 二维码页那行「买的是什么」取报价的 summary，服务端会带上厂商名。
    const quote = mockQuote({ summary: "GPT $100 套餐" });
    await userEvent.click(await screen.findByText(/^下一步/));
    await waitFor(() => expect(quote).toHaveBeenCalled());
    expect(quote.mock.calls[0][4]).toBe("openai");
    expect(await screen.findByText("确认订单 · GPT")).toBeTruthy();

    await userEvent.click(await screen.findByText(/^微信支付/));
    await waitFor(() => expect(createOrder).toHaveBeenCalled());
    expect(createOrder.mock.calls[0][5]).toBe("openai");
    expect(await screen.findByText(/GPT \$100 套餐/)).toBeTruthy();
  });

  it("Claude 套餐只卖 1 个月，GPT 照旧能选多月", async () => {
    seedClaudeOnly();
    renderDock();
    await userEvent.click(await screen.findByText("购买套餐"));
    await userEvent.click(await screen.findByText("Claude"));
    await userEvent.click(await screen.findByText("$100"));
    expect(await screen.findByText("1 个月")).toBeTruthy();
    expect(screen.queryByText("3 个月")).toBeNull();
    expect(screen.queryByText("12 个月")).toBeNull();

    await userEvent.click(screen.getByText("返回"));
    await userEvent.click(screen.getByText("返回"));
    await userEvent.click(await screen.findByText("GPT"));
    await userEvent.click(await screen.findByText("$100"));
    expect(await screen.findByText("12 个月")).toBeTruthy();
  });

  it("Claude 加量包最长 1 个月，周包保留", async () => {
    seedClaudeOnly();
    renderDock();
    await userEvent.click(await screen.findByText("购买套餐"));
    await userEvent.click(await screen.findByText("Claude"));
    await userEvent.click(await screen.findByText("购买加量包"));
    expect(await screen.findByText("1 周")).toBeTruthy();
    expect(screen.getByText("3 周")).toBeTruthy();
    expect(screen.getByText("1 个月")).toBeTruthy();
    expect(screen.queryByText("3 个月")).toBeNull();
    expect(screen.queryByText("12 个月")).toBeNull();
  });

  it("选了 Claude 时意图卡片按 Claude 那份档位说「更换 / 续费」", async () => {
    seedClaudeOnly();
    renderDock();
    await userEvent.click(await screen.findByText("购买套餐"));
    await userEvent.click(await screen.findByText("Claude"));

    expect(await screen.findByText("更换 / 续费套餐")).toBeTruthy();
  });

  it("从档位列表返回先回到选厂商那一步", async () => {
    seedClaudeOnly();
    renderDock();
    await userEvent.click(await screen.findByText("购买套餐"));
    await userEvent.click(await screen.findByText("GPT"));
    await screen.findByText("GPT · 选择套餐 · 微信支付");

    await userEvent.click(screen.getByText("返回"));
    expect(await screen.findByText("选择要购买的模型")).toBeTruthy();
  });

  it("加量包看的是这一家的 eligibility：只有 Claude 套餐时 GPT 加量包买不了", async () => {
    seedClaudeOnly();
    renderDock();
    await userEvent.click(await screen.findByText("购买套餐"));
    await userEvent.click(await screen.findByText("GPT"));
    expect(
      await screen.findByText("需先订阅 GPT 套餐，赠送额度不算"),
    ).toBeTruthy();
    await userEvent.click(screen.getByText("购买加量包"));

    expect(
      await screen.findByText(
        "需要先订阅 GPT 套餐才能购买 GPT 加量包（赠送额度不算）",
      ),
    ).toBeTruthy();
    expect(screen.getByText(/^下一步/).closest("button")).toBeDisabled();
  });

  it("服务端回 vendor_required 时退回选厂商那一步", async () => {
    seedClaudeOnly();
    renderDock();
    await userEvent.click(await screen.findByText("购买套餐"));
    await userEvent.click(await screen.findByText("Claude"));
    await userEvent.click(await screen.findByText("$100"));
    vi.spyOn(gateway, "fetchPlanQuote").mockRejectedValue(
      new GatewayApiError(400, "vendor_required"),
    );
    await userEvent.click(await screen.findByText(/^下一步/));

    await waitFor(() =>
      expect(toasts.error).toHaveBeenCalledWith("请重新选择要购买的套餐"),
    );
    expect(await screen.findByText("选择要购买的模型")).toBeTruthy();
  });

  it("目录不列厂商（老服务端）时没有这一步，请求也不带 vendor", async () => {
    vi.spyOn(gateway, "fetchPlanCatalog").mockResolvedValue(CATALOG);
    seedClaudeOnly();
    renderDock();
    await userEvent.click(await screen.findByText("购买套餐"));

    expect(await screen.findByText("选择套餐 · 微信支付")).toBeTruthy();
    expect(screen.queryByText("选择要购买的模型")).toBeNull();
    await userEvent.click(await screen.findByText("$100"));
    const quote = mockQuote();
    await userEvent.click(await screen.findByText(/^下一步/));
    await waitFor(() => expect(quote).toHaveBeenCalled());
    expect(quote.mock.calls[0][4]).toBeUndefined();
  });

  it("只有 Claude 套餐时开 Codex 转发：不开，直接带去买 GPT", async () => {
    seedClaudeOnly();
    renderDock("codex");
    await userEvent.click(await startButton());

    await waitFor(() =>
      expect(toasts.info).toHaveBeenCalledWith(
        "当前套餐不含 GPT 额度，Codex 需要 GPT 套餐",
      ),
    );
    expect(providersApi.startForwarding).not.toHaveBeenCalled();
    // 厂商已经按 app 预选好，不用再选一次。
    expect(await screen.findByText("GPT · 选择套餐 · 微信支付")).toBeTruthy();
  });

  it("只有 Claude 套餐时开 Claude 转发照常", async () => {
    seedClaudeOnly();
    renderDock("claude");
    await userEvent.click(await startButton());

    await waitFor(() =>
      expect(providersApi.startForwarding).toHaveBeenCalled(),
    );
  });

  it("绑定之前买的套餐两家通用，开 Codex 转发不拦", async () => {
    seedClaudeOnly([{ ...claudePro, vendor: undefined }]);
    renderDock("codex");
    await userEvent.click(await startButton());

    await waitFor(() =>
      expect(providersApi.startForwarding).toHaveBeenCalled(),
    );
  });

  it("账号屏给每份套餐标上厂商，没绑定的标「通用」", async () => {
    seedClaudeOnly([
      claudePro,
      { ...claudePro, grant_id: "g_old", tier: "starter", vendor: undefined },
    ]);
    renderDock();

    expect(await screen.findByText("我的套餐")).toBeTruthy();
    expect(screen.getByText("Claude")).toBeTruthy();
    expect(screen.getByText("通用")).toBeTruthy();
  });

  describe("Flex", () => {
    const FLEX_CATALOG: gateway.GatewayPlanCatalog = {
      ...VENDOR_CATALOG,
      vendors: ["flex", "claude", "openai"],
      vendor_details: [
        {
          id: "flex",
          label: "Flex",
          blurb: "灵活使用 Claude、GPT，一份额度两家通用",
        },
        { id: "claude", label: "Claude", blurb: "专用 Claude，额度更多" },
        { id: "openai", label: "GPT", blurb: "专用 GPT，额度更多" },
      ],
      periods: VENDOR_CATALOG.periods.map((p) => ({
        ...p,
        vendors:
          p.days === 30 && !p.extra_only
            ? ["flex", ...(p.vendors ?? [])]
            : p.vendors,
      })),
      extra: {
        ...VENDOR_CATALOG.extra,
        eligibility_by_vendor: {
          ...VENDOR_CATALOG.extra.eligibility_by_vendor,
          flex: {
            plan_in_force: false,
            active_paid_packs: 0,
            can_buy: false,
            reason: "pack_not_offered",
          },
        },
      },
    };
    const flexPro = { ...claudePro, grant_id: "g_flex_pro", vendor: "flex" };

    beforeEach(() => {
      vi.spyOn(gateway, "fetchPlanCatalog").mockResolvedValue(FLEX_CATALOG);
    });

    it("选厂商那一步 Flex 排在最前", async () => {
      seedClaudeOnly();
      renderDock();
      await userEvent.click(await screen.findByText("购买套餐"));
      await screen.findByText("选择要购买的模型");

      const names = ["Flex", "Claude", "GPT"].map((n) => screen.getByText(n));
      expect(
        names[0].compareDocumentPosition(names[1]) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(
        names[1].compareDocumentPosition(names[2]) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(
        screen.getByText("灵活使用 Claude、GPT，一份额度两家通用"),
      ).toBeTruthy();
    });

    it("选了 Flex 就只有套餐，没有加量包", async () => {
      seedClaudeOnly();
      renderDock();
      await userEvent.click(await screen.findByText("购买套餐"));
      await userEvent.click(await screen.findByText("Flex"));

      expect(
        await screen.findByText("Flex · 选择套餐 · 微信支付"),
      ).toBeTruthy();
      expect(screen.queryByText("购买加量包")).toBeNull();
    });

    it("只有 Flex 套餐时 Claude、Codex 转发都照常开", async () => {
      for (const app of ["claude", "codex"] as const) {
        seedClaudeOnly([flexPro]);
        const { unmount } = renderDock(app);
        await userEvent.click(await startButton());
        await waitFor(() =>
          expect(providersApi.startForwarding).toHaveBeenCalled(),
        );
        vi.mocked(providersApi.startForwarding).mockClear();
        unmount();
      }
    });

    it("只有 Claude 套餐时开 Codex 转发：带去选厂商，Flex 在最前", async () => {
      seedClaudeOnly();
      renderDock("codex");
      await userEvent.click(await startButton());

      await waitFor(() =>
        expect(toasts.info).toHaveBeenCalledWith(
          "当前套餐不含 GPT 额度，Codex 需要 GPT 或 Flex 套餐",
        ),
      );
      expect(providersApi.startForwarding).not.toHaveBeenCalled();
      expect(await screen.findByText("选择要购买的模型")).toBeTruthy();
    });
  });

  it("厂商标签用服务端写的 vendor_label", async () => {
    seedClaudeOnly([
      { ...claudePro, vendor_label: "Claude（服务端）" },
      {
        ...claudePro,
        grant_id: "g_old",
        tier: "starter",
        vendor: undefined,
        vendor_label: "两家通用",
      },
    ]);
    renderDock();

    expect(await screen.findByText("Claude（服务端）")).toBeTruthy();
    expect(screen.getByText("两家通用")).toBeTruthy();
  });
});

describe("LlmGatewaySubscriptionDock 注册邀请码", () => {
  async function openRegister() {
    localStorage.setItem(DOCK_OPEN_KEY, "1");
    renderDock();
    await userEvent.click(await screen.findByRole("button", { name: "注册" }));
  }

  async function fillAndSubmit() {
    await userEvent.type(screen.getByPlaceholderText("用户名"), "newbie");
    await userEvent.type(
      screen.getByPlaceholderText("you@example.com"),
      "newbie@example.com",
    );
    await userEvent.type(screen.getByPlaceholderText("密码"), "newpass123");
    const submits = screen.getAllByRole("button", { name: "注册" });
    await userEvent.click(submits[submits.length - 1]);
  }

  it("后台要求邀请码时必填，空着不发请求", async () => {
    vi.spyOn(gateway, "fetchGatewayRegistration").mockResolvedValue({
      invite_code_required: true,
      referral_codes_enabled: true,
    });
    const register = vi
      .spyOn(gateway, "registerGateway")
      .mockRejectedValue(new Error("stop here"));
    await openRegister();
    const field = await screen.findByLabelText("邀请码");
    await fillAndSubmit();
    expect(register).not.toHaveBeenCalled();
    await userEvent.type(field, "ABCDE-FGHJK");
    const submits = screen.getAllByRole("button", { name: "注册" });
    await userEvent.click(submits[submits.length - 1]);
    await waitFor(() => expect(register).toHaveBeenCalled());
    expect(register.mock.calls[0][0].inviteCode).toBe("ABCDE-FGHJK");
  });

  it("不要求邀请码但推荐返现开着：选填，空着照样注册", async () => {
    vi.spyOn(gateway, "fetchGatewayRegistration").mockResolvedValue({
      invite_code_required: false,
      referral_codes_enabled: true,
    });
    const register = vi
      .spyOn(gateway, "registerGateway")
      .mockRejectedValue(new Error("stop here"));
    await openRegister();
    expect(await screen.findByLabelText("邀请码（选填）")).toBeInTheDocument();
    await fillAndSubmit();
    await waitFor(() => expect(register).toHaveBeenCalled());
    expect(register.mock.calls[0][0].inviteCode).toBe("");
  });

  it("都关着时不显示邀请码框", async () => {
    vi.spyOn(gateway, "fetchGatewayRegistration").mockResolvedValue({
      invite_code_required: false,
      referral_codes_enabled: false,
    });
    await openRegister();
    await waitFor(() =>
      expect(screen.queryByPlaceholderText("ABCDE-FGHJK")).toBeNull(),
    );
  });

  it("问不到服务端时保持老样子：显示，不拦空值", async () => {
    vi.spyOn(gateway, "fetchGatewayRegistration").mockRejectedValue(
      new Error("404"),
    );
    const register = vi
      .spyOn(gateway, "registerGateway")
      .mockRejectedValue(new Error("stop here"));
    await openRegister();
    expect(await screen.findByLabelText("邀请码")).toBeInTheDocument();
    await fillAndSubmit();
    await waitFor(() => expect(register).toHaveBeenCalled());
  });
});
