// 比赛详情下方的评论区（Waline）

import "@waline/client/waline.css";
import type { Match } from "../core/types.js";
import type { State } from "../core/config.js";
import { WALINE_SERVER_URL } from "../core/config.js";
import { getLang, t } from "../core/i18n.js";

interface WalineHandle {
  destroy: () => void;
}

/** 当前挂载的实例；视图重绘或切换比赛前先销毁旧实例 */
let instance: WalineHandle | null = null;
/** 挂载代号：异步加载客户端期间视图若已重绘，旧回调据此刻意放弃 */
let generation = 0;

/** 销毁当前评论区实例 */
export function destroyComments(): void {
  generation++;
  instance?.destroy();
  instance = null;
}

/** 评论路径：按站点、板块与比赛日期区分，每场比赛一个独立列表 */
function matchPath(state: State, match: Match): string {
  const site =
    state.config.site === "event" ? `event/${state.eventEdition ?? "ocg"}` : state.config.site;
  return `/${site}/${match.date.replace(/\//g, "-")}`;
}

/** 构建某场比赛下方的评论区；未配置服务端地址时返回 null */
export function buildComments(state: State, match: Match): HTMLElement | null {
  destroyComments();
  if (!WALINE_SERVER_URL) return null;

  const section = document.createElement("section");
  section.className = "comments";
  const title = document.createElement("h3");
  title.className = "comments-title";
  title.textContent = t("comments.title");
  const host = document.createElement("div");
  section.append(title, host);

  const gen = generation;
  // 按需加载客户端，避免未启用评论区时拖慢首屏
  import("@waline/client/full")
    .then(({ init }) => {
      if (gen !== generation) return;
      const isEn = getLang() === "en";
      instance = init({
        el: host,
        serverURL: WALINE_SERVER_URL,
        path: matchPath(state, match),
        lang: isEn ? "en" : "zh-CN",
        locale: isEn
          ? { nick: "Name", mail: "Email", placeholder: "Please enter your comment here…" }
          : { placeholder: "请在此处输入评论……" },
        // 深色主题由站点 CSS 变量驱动（见 styles.css 的 Waline 配色段），无需组件自身适配
        login: "disable",
        meta: ["nick", "mail"],
        requiredMeta: ["nick", "mail"],
        noRss: true,
        comment: false,
        pageview: false,
        search: false,
        emoji: false,
        imageUploader: false,
      });
    })
    .catch((err: unknown) => console.error("Failed to load Waline:", err));

  return section;
}
