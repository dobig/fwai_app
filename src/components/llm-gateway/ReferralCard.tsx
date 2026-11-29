// 邀请好友。码、规则、三个总数，全部来自 GET /v1/referral；规则那句话是
// 服务端写的，原样显示。
//
// 返现只能抵扣购买、不能提现，所以没有「提现」之类的按钮：余额在结账页的
// 「余额抵扣」一行里自动花掉。

import { useEffect, useState } from "react";
import { Check, Copy } from "lucide-react";
import { toast } from "sonner";
import type { GatewayReferral } from "@/lib/api/llm-gateway";
import { copyText } from "@/lib/clipboard";
import { formatMicrosUSD } from "./planCatalog";

export function ReferralCard({ referral }: { referral: GatewayReferral }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);

  const copy = async () => {
    try {
      await copyText(referral.code);
      setCopied(true);
    } catch {
      toast.error("复制失败");
    }
  };

  const stats = [
    { label: "已邀请", value: `${referral.invited_count} 人` },
    { label: "累计返现", value: formatMicrosUSD(referral.earned_micros) },
    { label: "可用余额", value: formatMicrosUSD(referral.balance_micros) },
  ];

  return (
    <div className="mt-3.5 rounded-xl border border-border bg-muted/40 p-3">
      <div className="text-[11px] font-medium text-muted-foreground">
        邀请好友
      </div>
      <div className="mt-1.5 flex items-center justify-between gap-2">
        <span
          className={`min-w-0 truncate font-mono text-lg font-semibold tracking-[0.18em] ${
            referral.disabled ? "text-muted-foreground line-through" : ""
          }`}
          data-testid="referral-code"
        >
          {referral.code}
        </span>
        {referral.disabled ? (
          <span className="flex-none rounded bg-muted px-1.5 py-0.5 text-[10px] font-semibold text-muted-foreground">
            已停用
          </span>
        ) : (
          <button
            type="button"
            className="flex flex-none items-center gap-1 rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs font-medium transition hover:bg-muted"
            onClick={() => void copy()}
          >
            {copied ? (
              <Check className="h-3.5 w-3.5 text-green-600 dark:text-green-400" />
            ) : (
              <Copy className="h-3.5 w-3.5" />
            )}
            {copied ? "已复制" : "复制"}
          </button>
        )}
      </div>
      {/* 停用的码不再返现，规则那句话（「好友每次付款，你得 …」）就不对了。 */}
      {!referral.disabled && referral.rules && (
        <p className="mt-1.5 text-[11px] leading-relaxed text-muted-foreground">
          {referral.rules}
        </p>
      )}
      <div className="mt-2.5 grid grid-cols-3 gap-2 border-t border-border pt-2.5">
        {stats.map((s) => (
          <div key={s.label} className="min-w-0">
            <div className="truncate text-sm font-semibold">{s.value}</div>
            <div className="text-[10px] text-muted-foreground">{s.label}</div>
          </div>
        ))}
      </div>
    </div>
  );
}
