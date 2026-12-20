import type { ScanReport } from './scanner.ts';

function compactEvidence(evidence: Record<string, unknown>, maxLength = 360): string {
  const json = JSON.stringify(evidence);
  return json.length > maxLength ? `${json.slice(0, maxLength - 1)}…` : json;
}

export function formatJsonReport(report: ScanReport): string {
  return JSON.stringify(report, null, 2);
}

export function formatHumanReport(report: ScanReport): string {
  const lines: string[] = [];
  lines.push(`${report.tool.name} v${report.tool.version} — x402 Kite 卖方一致性报告`);
  lines.push('');
  lines.push(`目标      : ${report.target.method} ${report.target.url}`);
  lines.push(
    `首次响应  : HTTP ${report.response.status} · PAYMENT-REQUIRED ${
      report.response.paymentRequiredHeaderPresent ? '存在' : '不存在'
    }${report.response.bodyTruncated ? ' · body 已截断' : ''}`,
  );

  const challenge = report.challenge;
  if (challenge.x402Version !== null) {
    lines.push(
      `Challenge : x402 v${challenge.x402Version} · 来源 ${challenge.source ?? '无'} · ${
        challenge.optionCount
      } 个 accepts 选项`,
    );
  } else {
    lines.push(
      `Challenge : 无法解析（${challenge.decodeErrors.map((issue) => issue.code).join(', ') || '无错误码'}）`,
    );
  }

  const probe = report.paidProbe;
  const responseHeaderLabel =
    probe?.paymentResponseHeaderName ??
    (probe?.headerName === 'X-Payment' ? 'X-PAYMENT-RESPONSE' : 'PAYMENT-RESPONSE');
  if (!probe) {
    lines.push('支付回放  : 未执行（仅未支付静态检查）');
  } else if (probe.fetchError) {
    lines.push(`支付回放  : 已执行（${probe.mode}，${probe.headerName}）→ 请求失败：${probe.fetchError}`);
  } else {
    const summary = probe.paymentResponseSummary;
    let settlement: string;
    if (summary && (summary.simulated === true || summary.mock === true)) {
      settlement = `${responseHeaderLabel} 有（标有 mock/simulated：仅本地模拟结算，未上链）`;
    } else if (summary) {
      settlement = `${responseHeaderLabel} 有（仅结构检查，未独立验证链上结算）`;
    } else if (probe.paymentResponseHeaderPresent) {
      settlement = `${responseHeaderLabel} 无法解析`;
    } else {
      settlement = `${responseHeaderLabel} 缺失`;
    }
    lines.push(
      `支付回放  : 已执行（${probe.mode}，${probe.headerName}）→ HTTP ${probe.status} · ${settlement}`,
    );
    lines.push(
      `            凭证回显: ${
        probe.echoDetected ? `检测到（${probe.echoLocations.join(', ')}）` : '未检测到'
      }`,
    );
  }

  lines.push(
    `结论      : ${report.summary.verdict.toUpperCase()} — ${report.summary.pass} pass / ${
      report.summary.warn
    } warn / ${report.summary.fail} fail`,
  );
  lines.push('');
  lines.push('范围说明  : 仅离线协议/结构检查；不广播交易，也不证明链上结算。');
  if (report.scope.mockSettlementObserved) {
    lines.push(`            ${responseHeaderLabel} 标有 mock/simulated：只表示本地模拟结算，未上链。`);
  }
  lines.push('');
  lines.push('规则结果');
  lines.push('--------');
  for (const finding of report.findings) {
    lines.push(`[${finding.status.toUpperCase()}] ${finding.id}  ${finding.title}`);
    lines.push(`       ${finding.message}`);
    lines.push(`       证据: ${compactEvidence(finding.evidence)}`);
  }
  if (report.notEvaluated.length > 0) {
    lines.push('');
    lines.push(
      `未评估    : ${report.notEvaluated
        .map((item) => `${item.id}（${item.reason}）`)
        .join('；')}`,
    );
  }
  return `${lines.join('\n')}\n`;
}
