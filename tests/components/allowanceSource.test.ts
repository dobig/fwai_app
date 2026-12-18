import { describe, it, expect } from "vitest";
import {
  allowanceNotice,
  currentSource,
  effectiveSource,
  exhaustedWindows,
  hasDualSource,
  organizationUnavailableText,
  personalHasAllowance,
  windowExhausted,
} from "@/components/llm-gateway/allowanceSource";
import type { GatewayOrganization } from "@/lib/api/llm-gateway";

// 组织成员的两份额度（llm_gateway#858）。盯的是：
// 1. 老网关（没有来源字段）一律退回「只有组织额度」，没有任何提示；
// 2. 组织额度不可用、网关自动用个人时，说清楚原因；
// 3. 组织额度用完时给「切换到个人额度」（有个人套餐时），否则给购买；
// 4. 选了个人却没有个人套餐时，给切回组织（组织能用时）和购买。

function org(patch: Partial<GatewayOrganization> = {}): GatewayOrganization {
  return {
    organization: { name: "Acme" },
    current_project_id: "prj_core",
    projects: [
      {
        id: "prj_core",
        name: "核心模型",
        has_allowance: true,
        five_hour: { used_percent: 41 },
        week: { used_percent: 8 },
      },
      {
        id: "prj_app",
        name: "应用平台",
        has_allowance: true,
        five_hour: { used_percent: 0 },
        week: { used_percent: 0 },
      },
    ],
    current_source: "organization",
    effective_source: "organization",
    organization_unavailable: null,
    personal: {
      has_allowance: true,
      five_hour: { used_percent: 12.5 },
      week: { used_percent: 3 },
    },
    ...patch,
  };
}

function oldGatewayOrg(): GatewayOrganization {
  const o = org();
  delete o.current_source;
  delete o.effective_source;
  delete o.organization_unavailable;
  delete o.personal;
  return o;
}

describe("来源解析", () => {
  it("老网关：没有双来源，一律按组织算", () => {
    const o = oldGatewayOrg();
    expect(hasDualSource(o)).toBe(false);
    expect(currentSource(o)).toBe("organization");
    expect(effectiveSource(o)).toBe("organization");
    expect(allowanceNotice(o)).toBeNull();
  });

  it("新网关：以服务端的 effective_source 为准", () => {
    const o = org({ effective_source: "personal" });
    expect(hasDualSource(o)).toBe(true);
    expect(effectiveSource(o)).toBe("personal");
  });

  it("服务端没给 effective_source 时按规则推：组织不可用就是个人", () => {
    expect(
      effectiveSource(
        org({
          effective_source: undefined,
          organization_unavailable: "no_project",
        }),
      ),
    ).toBe("personal");
    expect(
      effectiveSource(
        org({ effective_source: undefined, current_source: "personal" }),
      ),
    ).toBe("personal");
    expect(effectiveSource(org({ effective_source: undefined }))).toBe(
      "organization",
    );
  });

  it("不可用原因都有中文说法，不认识的返回 null", () => {
    expect(organizationUnavailableText("organization_disabled")).toBe(
      "组织已停用",
    );
    expect(organizationUnavailableText("member_disabled")).toBe(
      "你在组织里的账号已停用",
    );
    expect(organizationUnavailableText("no_project")).toBe("还没有加入项目");
    expect(organizationUnavailableText("pool_lapsed")).toBe("组织的额度已到期");
    expect(organizationUnavailableText("no_allocation")).toBe(
      "当前项目没有给你分配额度",
    );
    expect(organizationUnavailableText("something_new")).toBeNull();
    expect(organizationUnavailableText(null)).toBeNull();
  });

  it("个人额度：组织信息优先，没有就看 /v1/subscription 的 personal", () => {
    expect(personalHasAllowance(org())).toBe(true);
    const o = oldGatewayOrg();
    expect(personalHasAllowance(o)).toBe(false);
    expect(
      personalHasAllowance(o, {
        active: true,
        personal: { active: true },
      }),
    ).toBe(true);
  });

  it("用满的窗口：5 小时和本周分开算", () => {
    const p = org().projects[0];
    expect(exhaustedWindows(p)).toEqual([]);
    expect(
      exhaustedWindows({ ...p, five_hour: { used_percent: 100 } }),
    ).toEqual(["5 小时"]);
    expect(
      exhaustedWindows({
        ...p,
        five_hour: { used_percent: 100 },
        week: { used_percent: 100 },
      }),
    ).toEqual(["5 小时", "本周"]);
    expect(
      exhaustedWindows({
        ...p,
        has_allowance: false,
        week: { used_percent: 100 },
      }),
    ).toEqual([]);
  });

  it("网关给了 exhausted 就以它为准，不看百分比", () => {
    const p = org().projects[0];
    expect(
      exhaustedWindows({
        ...p,
        five_hour: { used_percent: 99.6, exhausted: true },
        week: { used_percent: 100, exhausted: false },
      }),
    ).toEqual(["5 小时"]);
    expect(
      exhaustedWindows({
        ...p,
        has_allowance: false,
        week: { used_percent: 0, exhausted: true },
      }),
    ).toEqual([]);
  });

  it("windowExhausted：老网关没有 exhausted 时退回 used_percent >= 100", () => {
    expect(windowExhausted(null)).toBe(false);
    expect(windowExhausted(undefined)).toBe(false);
    expect(windowExhausted({ used_percent: 99.9 })).toBe(false);
    expect(windowExhausted({ used_percent: 100 })).toBe(true);
    expect(windowExhausted({ used_percent: 100, exhausted: false })).toBe(
      false,
    );
    expect(windowExhausted({ used_percent: 0, exhausted: true })).toBe(true);
  });
});

describe("allowanceNotice", () => {
  it("组织额度可用、没用完：没有提示", () => {
    expect(allowanceNotice(org())).toBeNull();
  });

  it("组织不可用、自动用个人：说原因，正在使用个人套餐", () => {
    expect(
      allowanceNotice(
        org({
          effective_source: "personal",
          organization_unavailable: "pool_lapsed",
        }),
      ),
    ).toEqual({
      kind: "fallback",
      text: "组织额度暂不可用（组织的额度已到期），正在使用个人套餐",
      actions: [],
    });
  });

  it("不认识的原因：不写括号", () => {
    expect(
      allowanceNotice(
        org({
          effective_source: "personal",
          organization_unavailable: "brand_new_reason",
        }),
      )?.text,
    ).toBe("组织额度暂不可用，正在使用个人套餐");
  });

  it("当前项目没分额度、别的项目有：顺带给切换项目", () => {
    expect(
      allowanceNotice(
        org({
          effective_source: "personal",
          organization_unavailable: "no_allocation",
        }),
      )?.actions,
    ).toEqual(["projects"]);
  });

  it("组织不可用、也没有个人套餐：给购买", () => {
    const n = allowanceNotice(
      org({
        effective_source: "personal",
        organization_unavailable: "organization_disabled",
        personal: { has_allowance: false, five_hour: null, week: null },
      }),
    );
    expect(n?.text).toBe(
      "组织额度暂不可用（组织已停用），也没有可用的个人套餐",
    );
    expect(n?.actions).toEqual(["buy"]);
  });

  it("组织额度用完、有个人套餐：给切换到个人额度", () => {
    const o = org();
    o.projects[0].week = { used_percent: 100 };
    expect(allowanceNotice(o)).toEqual({
      kind: "org_exhausted",
      text: "「核心模型」的本周额度已用完，可以切换到个人额度继续使用。",
      actions: ["switch_personal"],
    });
  });

  it("组织额度用完、没有个人套餐：给购买", () => {
    const o = org({
      personal: { has_allowance: false, five_hour: null, week: null },
    });
    o.projects[0].five_hour = { used_percent: 100 };
    const n = allowanceNotice(o);
    expect(n?.kind).toBe("org_exhausted");
    expect(n?.actions).toEqual(["buy"]);
  });

  it("扣的是个人额度时，组织用满不提示切换", () => {
    const o = org({ current_source: "personal", effective_source: "personal" });
    o.projects[0].week = { used_percent: 100 };
    expect(allowanceNotice(o)).toBeNull();
  });

  it("选了个人却没有个人套餐：组织能用时给切回组织和购买", () => {
    const n = allowanceNotice(
      org({
        current_source: "personal",
        effective_source: "personal",
        personal: { has_allowance: false, five_hour: null, week: null },
      }),
    );
    expect(n?.kind).toBe("personal_missing");
    expect(n?.actions).toEqual(["switch_org", "buy"]);
  });

  it("选了个人却没有个人套餐、组织也不能用：只给购买", () => {
    const n = allowanceNotice(
      org({
        current_source: "personal",
        effective_source: "personal",
        organization_unavailable: "pool_lapsed",
        personal: { has_allowance: false, five_hour: null, week: null },
      }),
    );
    expect(n?.actions).toEqual(["buy"]);
  });
});
