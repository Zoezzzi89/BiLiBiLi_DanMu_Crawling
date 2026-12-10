import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openDb } from "../../../server/src/store/db.ts";
import { OUT_DIR, STATE_DIR, loadState, runUrl } from "../shared/state.ts";

/** 一次性历史抓取完成后，补充论文复核所需的 CSV、视频信息与收集记录。 */
export async function enrich() {
  const st = loadState();
  if (!st || st.status !== "done") {
    console.log("历史抓取尚未全部完成，暂不生成补充材料");
    return;
  }
  const db = openDb(join(STATE_DIR, "bdc.sqlite"));
  const csvDir = join(OUT_DIR, "csv");
  mkdirSync(csvDir, { recursive: true });
  const collectedAt = new Date();
  const bj = (value: number | Date) => {
    const d = typeof value === "number" ? new Date(value * 1000) : value;
    return new Date(d.getTime() + 8 * 3600_000).toISOString().replace("T", " ").replace(/\.\d{3}Z$/, "");
  };
  const cell = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const header = [
    "danmaku_id", "progress_seconds", "content", "mode", "fontsize", "color_decimal", "color_hex",
    "send_time_unix", "send_time_beijing", "pool", "user_hash", "weight", "bvid", "aid", "cid", "episode_title",
  ];
  const episodes: unknown[][] = [];
  const errors: string[] = [];

  for (const [index, it] of st.items.entries()) {
    const rows = db.prepare(
      `SELECT id,progress,mode,fontsize,color,ctime,pool,mid_hash,weight,content
       FROM danmaku WHERE cid=? ORDER BY progress,id`,
    ).all(it.cid) as any[];
    const csv = [header.join(",")];
    for (const d of rows) {
      const color = Number(d.color) >>> 0;
      csv.push([
        d.id, (Number(d.progress) / 1000).toFixed(3), d.content, d.mode, d.fontsize, d.color,
        `#${color.toString(16).padStart(6, "0").toUpperCase()}`, d.ctime, bj(Number(d.ctime)), d.pool,
        d.mid_hash, d.weight, it.bvid ?? "", it.aid ?? "", it.cid, it.title,
      ].map(cell).join(","));
    }
    const name = `${String(index + 1).padStart(2, "0")}-${it.title}`.replace(/[\\/:*?"<>|]/g, "_").slice(0, 90);
    writeFileSync(join(csvDir, `${name}.${it.cid}.csv`), "\uFEFF" + csv.join("\n") + "\n");

    let view: number | string = "";
    let biliDanmaku: number | string = "";
    const metadataAt = new Date();
    try {
      const q = it.bvid ? `bvid=${encodeURIComponent(it.bvid)}` : `aid=${it.aid}`;
      const url = `https://api.bilibili.com/x/web-interface/view?${q}`;
      const response = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0", Referer: "https://www.bilibili.com/" } });
      const json = await response.json() as any;
      if (!response.ok || json.code !== 0) throw new Error(`HTTP ${response.status}; B站代码 ${json.code}; ${json.message ?? ""}`);
      view = json.data.stat?.view ?? "";
      biliDanmaku = json.data.stat?.danmaku ?? "";
    } catch (e) {
      errors.push(`${it.title}（cid ${it.cid}）：视频播放量和页面弹幕数获取失败：${(e as Error).message}`);
    }
    episodes.push([
      index + 1, it.epId ?? "", it.bvid ?? "", it.aid ?? "", it.cid, it.title, it.videoTitle ?? "",
      it.duration ?? "", it.pubdate ? bj(it.pubdate) : "", bj(metadataAt), view, biliDanmaku, rows.length,
      it.history.phase, it.history.requests,
    ]);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }

  const episodeHeader = [
    "episode_index", "ep_id", "bvid", "aid", "cid", "episode_title", "series_title", "duration_seconds",
    "pubdate_beijing", "metadata_collected_at_beijing", "view_at_collection", "bilibili_danmaku_count_at_collection",
    "collected_danmaku_rows", "history_status", "history_request_count",
  ];
  writeFileSync(
    join(OUT_DIR, "episodes.csv"),
    "\uFEFF" + [episodeHeader.join(","), ...episodes.map((r) => r.map(cell).join(","))].join("\n") + "\n",
  );

  const sourceUrl = runUrl ?? "本机运行";
  const log = `# 弹幕收集过程记录

- 剧集：${st.title}
- 来源链接：${st.request.links}
- 收集模式：只收集当前可获取的历史弹幕，不开启实时监听
- 任务开始时间（北京时间）：${bj(st.createdAt / 1000)}
- 补充材料生成时间（北京时间）：${bj(collectedAt)}
- 是否登录 B 站：是（通过 B 站 App 扫码；本记录不保存账号名或登录凭证）
- 历史弹幕接口：\`https://api.bilibili.com/x/v2/dm/web/history/seg.so?type=1&oid={cid}&date={YYYY-MM-DD}\`
- 剧集解析接口：\`https://api.bilibili.com/pgc/view/web/season?season_id=25810\`
- 播放量及页面弹幕数接口：\`https://api.bilibili.com/x/web-interface/view?bvid={bvid}\`
- 原项目：https://github.com/HengXin666/BiLiBiLi_DanMu_Crawling
- 本次运行仓库：https://github.com/${process.env.GITHUB_REPOSITORY ?? "本地副本"}
- 本次运行代码提交：${process.env.GITHUB_SHA ?? "本地版本"}
- 运行记录：${sourceUrl}

## 完整性说明

“收集条数”是本次接口实际返回并成功写入数据库、按弹幕 ID 去重后的条数；“页面弹幕数”是收集时视频信息接口返回的数值，两者口径可能不同。接口无法保证找回本次收集前已经被删除或挤出且从未保存过的弹幕。

## 字段说明

- \`progress_seconds\`：弹幕在视频中的出现时间，秒；原始毫秒值除以 1000。
- \`mode\`：弹幕类型；1–3 滚动、4 底部、5 顶部、6 逆向、7 高级、8 代码、9 BAS。
- \`color_decimal\` / \`color_hex\`：颜色的十进制原值 / 十六进制表示。
- \`send_time_unix\` / \`send_time_beijing\`：发送时间的 Unix 秒原值 / 北京时间。
- \`pool\`：弹幕池；0 普通、1 字幕、2 特殊（代码/BAS）。
- \`user_hash\`：B 站接口返回的用户匿名哈希，不是可直接识别的账号名。
- \`weight\`：弹幕权重；0 表示接口未下发权重。
- 每个 CSV 对应一集，并重复附有该集的 BV 号、aid、cid 和标题，便于合并后溯源。

## 异常记录

${errors.length ? errors.map((e) => `- ${e}`).join("\n") : "- 无；八集的视频信息接口均成功返回。"}
`;
  writeFileSync(join(OUT_DIR, "collection_log.md"), log);
  writeFileSync(join(OUT_DIR, "SCRIPT_SOURCE.txt"),
    `原项目：https://github.com/HengXin666/BiLiBiLi_DanMu_Crawling\n本次脚本：https://github.com/${process.env.GITHUB_REPOSITORY ?? "本地副本"}/tree/${process.env.GITHUB_SHA ?? "main"}\n运行记录：${sourceUrl}\n补充导出脚本：apps/action/src/commands/enrich.ts\n`);
  db.close();
  console.log(`补充材料已生成：${st.items.length} 集，${episodes.reduce((n, r) => n + Number(r[12]), 0)} 条弹幕`);
}
