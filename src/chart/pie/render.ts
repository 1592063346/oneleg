import type { DeckCount, Match } from "../../core/types.js";
import { totalDecks } from "../../core/data.js";
import { escapeHtml } from "../../core/html.js";
import { deckComment, deckName, eliminationDeckComment, matchTitle, t } from "../../core/i18n.js";
import { seriesColor } from "../../core/palette.js";
import { arcPath, arcRingPath, el, polarToCartesian, svgRoot } from "../svg.js";
import { hideTooltip, showTooltip } from "../tooltip.js";
import { partitionDecks, type Slice } from "./partition.js";
import { buildOthersDetail } from "./others.js";

// 引导线的几何，绘制与收边共用
const LEADER_RADIAL = 22; // 自圆弧引出的径向段
const LEADER_HORIZ = 26; // 水平段
const LABEL_GAP = 6; // 末段到文字的水平间距
const NAME_FONT = 14; // 名称行字号
const SUB_FONT = 12; // 数量行与子卡组行字号
const ARCHETYPE_LINE_MAX = 200; // 子卡组行超过此宽度即在分号后折行
const ARCHETYPE_LINE_HEIGHT = 15; // 子卡组折行后的行距
const CROP_PAD = 8; // 收边时内容外侧留的余量
// 焦点沿四等分线偏移的占比检测区间
const FOCUS_SHIFT_MIN_PCT = 0.08;
const FOCUS_SHIFT_MAX_PCT = 0.25;
// 焦点归一化坐标之于图片的偏移检测幅度
const FOCUS_NORM_SHIFT_DELTA = 0.1;

// 基准画布：绘制坐标由它推出，实际幅面在画完后按标签实测收边（见 cropPies）
const W = 760;
const H = 520;
const R = 175;
const CX = W / 2;
const CY = H / 2;
const OTHERS_LABEL = "others";

/** 饼图卡图与 center.json 所在目录 */
const PIC_DIR = "./sources/pic/";

// 图片中心配置
interface ImageCenterConfig {
  center: [number, number];
  size: [number, number];
}
let imageCenters: Record<string, ImageCenterConfig> = {};
/** 进行中或已完成的加载；失败时置空，下次绘制饼图时重试 */
let centersPending: Promise<void> | null = null;

/** 加载图片中心配置。饼图须待其就绪后绘制，否则焦点一律退回默认值 */
function loadImageCenters(): Promise<void> {
  if (!centersPending) {
    centersPending = fetch(PIC_DIR + "center.json")
      .then((response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return response.json() as Promise<{ centers?: Record<string, ImageCenterConfig> }>;
      })
      .then((data) => {
        imageCenters = data.centers || {};
      })
      .catch((err: unknown) => {
        centersPending = null;
        console.warn("Failed to load image centers:", err);
      });
  }
  return centersPending;
}


/**
 * 渲染某场比赛的卡组饼图分布。
 * colorMap 提供"卡组名 -> 固定色槽"，使颜色跟随卡组身份而非本场排名。
 * rankings 为排名信息（冠亚四强），合并到同一框内。
 * loadOthersImage 控制是否为 others 加载图片，默认为 false（纯色）。
 */
export function renderPie(
  match: Match,
  colorMap: Map<string, number>,
  rankings?: HTMLElement,
  loadOthersImage: boolean = false
): HTMLElement {
  const container = document.createElement("div");
  container.className = "pie-view-inner";

  const chartTitle = document.createElement("h3");
  chartTitle.className = "pie-title";
  chartTitle.textContent = t("pieChart.title");
  container.appendChild(chartTitle);

  // 排名信息（若有）插入饼图前，用短横线分隔
  if (rankings) {
    container.appendChild(rankings);
    const divider = document.createElement("hr");
    divider.className = "pie-divider";
    container.appendChild(divider);
  }

  // 淘汰赛饼图（若有）：位于冠亚四强与环境总饼图之间，
  // 上下各用一条横线隔开；不划分 others，全部展示。
  const elim = match.elimination_decks;
  if (elim && elim.length > 0) {
    const elimTotal = elim.reduce((s, d) => s + d.num, 0);
    container.appendChild(
      buildPieSection(
        match,
        [...elim],
        [],
        elimTotal,
        colorMap,
        false,
        t("pieChart.elimTitle", { title: matchTitle(match) }),
        t("pieChart.elimCaption"),
        eliminationDeckComment(match),
        container
      )
    );

    const divider = document.createElement("hr");
    divider.className = "pie-divider";
    container.appendChild(divider);
  }

  if (match.decks.length === 0) {
    const empty = document.createElement("p");
    empty.className = "empty-note";
    empty.textContent = t("pieChart.empty");
    container.appendChild(empty);
    return container;
  }

  const total = totalDecks(match);
  const { shown, others } = partitionDecks(match.decks);
  container.appendChild(
    buildPieSection(
      match, shown, others, total, colorMap, loadOthersImage,
      matchTitle(match), t("pieChart.caption"), deckComment(match), container
    )
  );

  return container;
}

/**
 * 构建单个饼图区块（饼图 SVG + 说明文字 + others 明细），图片预加载完成后再渲染。
 * caption 为饼图左上角的标注文字；comment 为饼图下方的说明文字（可含 HTML）。
 * exportTitle 为导出图片的文件名基底，导出按钮下线期间用不上，
 * 接入时去掉下划线即可（其调用处见下方注释）。
 * container 为同一场比赛饼图共同的父容器，画完就地对整组收边（见 cropPies）。
 */
function buildPieSection(
  match: Match,
  shown: DeckCount[],
  others: DeckCount[],
  total: number,
  colorMap: Map<string, number>,
  loadOthersImage: boolean,
  _exportTitle: string,
  caption: string,
  comment: string,
  container: HTMLElement
): HTMLElement {
  const host = document.createElement("div");
  const othersSum = others.reduce((s, d) => s + d.num, 0);

  // 组装扇区：先展示的卡组，最后（若有）others
  const slices: Slice[] = [];
  let angle = 0;
  const pushSlice = (
    name: string,
    num: number,
    color: string,
    isOthers: boolean,
    archetypes?: Array<{ name: string; num: number }>
  ) => {
    const pct = num / total;
    const sweep = pct * 360;
    slices.push({ name, num, pct, start: angle, end: angle + sweep, color, isOthers, archetypes });
    angle += sweep;
  };
  for (const d of shown) {
    pushSlice(d.name, d.num, seriesColor(colorMap.get(d.name) ?? 0), false, d.archetypes);
  }
  if (othersSum > 0) {
    pushSlice(OTHERS_LABEL, othersSum, othersColor(), true);
  }

  // 收集所有需要加载的图片 URL（根据 loadOthersImage 参数决定是否加载 others）
  const imageUrls = new Set<string>();
  for (const slice of slices) {
    if (loadOthersImage || !slice.isOthers) {
      imageUrls.add(imageHref(slice.name));
      if (slice.archetypes) {
        for (const archetype of slice.archetypes) {
          imageUrls.add(imageHref(archetype.name));
        }
      }
    }
  }

  // 创建加载提示
  const loadingMsg = document.createElement("p");
  loadingMsg.className = "empty-note";
  loadingMsg.textContent = t("pieChart.loading");
  host.appendChild(loadingMsg);

  // 使用 HTML Image 对象预加载所有图片到浏览器缓存
  const imageLoadPromises = Array.from(imageUrls).map((url) => {
    return new Promise<void>((resolve) => {
      const img = new Image();
      img.onload = () => resolve();
      img.onerror = () => resolve(); // 加载失败也继续（保留纯色底）
      // 超时保护（20秒）
      setTimeout(() => resolve(), 20000);
      img.src = url; // 开始加载
    });
  });

  // 所有图片预加载完成、图片中心配置就绪后，再构建和显示饼图
  Promise.all([...imageLoadPromises, loadImageCenters()]).then(() => {
    // 移除加载提示
    loadingMsg.remove();

    // 现在构建饼图（此时图片已在浏览器缓存中）
    const chartCol = document.createElement("div");
    chartCol.className = "pie-wrap";
    chartCol.setAttribute("data-export-target", "true");

    // 标注文字独占一行，位于饼图上方
    const head = document.createElement("div");
    head.className = "pie-head";
    const cap = document.createElement("div");
    cap.className = "pie-caption";
    cap.textContent = caption;
    // 右上角的“导出图片”按钮暂时下线：实现保留在 chart/exportImage.ts，
    // 恢复时引入 createExportButton，再把它 append 回这一行即可
    head.append(cap);

    chartCol.append(head, buildSvg(match, slices, loadOthersImage));
    host.appendChild(chartCol);
    // 挂上 DOM 才量得到标签尺寸，故收边在此
    cropPies(container);

    // 饼图下方的说明文字：与比赛描述同字号、同颜色，可含 HTML
    if (comment) {
      const note = document.createElement("div");
      note.className = "pie-comment";
      note.innerHTML = "* " + comment;
      host.appendChild(note);
    }

    // others 明细
    if (others.length > 0) {
      host.appendChild(buildOthersDetail(others, othersSum));
    }
  });

  return host;
}

function buildSvg(match: Match, slices: Slice[], loadOthersImage: boolean): SVGSVGElement {
  const svg = svgRoot(W, H);
  // 收边失败时的兜底：不放得比基准画布更宽
  svg.style.maxWidth = `${W}px`;
  svg.setAttribute("aria-label", t("pieChart.aria", { title: matchTitle(match) }));
  const surface =
    getComputedStyle(document.documentElement).getPropertyValue("--surface-1").trim() ||
    "#fcfcfb";

  const defs = el("defs");
  svg.appendChild(defs);
  const uid = Math.random().toString(36).slice(2, 8);

  // 饼体单独成组，便于整体裁剪出展开动画（见 animateSweep）
  const content = el("g", { class: "pie-sweep" });

  // 追踪调试信息（已禁用）
  // const debugInfo: Array<{ name: string; centerX: number; centerY: number; mid: number }> = [];

  slices.forEach((s, i) => {
    const d = arcPath(CX, CY, R, s.start, s.end);
    const path = el("path", {
      d,
      fill: s.color,
      stroke: surface, // 2px 表面间隙分隔相邻扇区
      "stroke-width": 2,
      "stroke-linejoin": "round",
    });
    path.style.cursor = "default";
    path.style.transition = "opacity .12s ease";

    const move = (ev: MouseEvent) => {
      const text = t("pieChart.tooltip", { num: s.num, pct: (s.pct * 100).toFixed(1) });
      showTooltip(
        `<strong>${escapeHtml(deckName(s.name))}</strong><br>${escapeHtml(text)}`,
        ev.clientX,
        ev.clientY
      );
    };
    path.addEventListener("mouseenter", (ev) => {
      path.style.opacity = "0.82";
      move(ev);
    });
    path.addEventListener("mousemove", move);
    path.addEventListener("mouseleave", () => {
      path.style.opacity = "1";
      hideTooltip();
    });
    content.appendChild(path);

    // 饼块背景图：根据 center.json 中指定的图片中心进行定位
    // 根据 loadOthersImage 参数决定是否为 others 添加背景图
    if (loadOthersImage || !s.isOthers) {
      const clipId = `slice-${uid}-${i}`;
      const clip = el("clipPath", { id: clipId });
      clip.appendChild(el("path", { d }));
      defs.appendChild(clip);

      // 角平分线的角度
      const mid = (s.start + s.end) / 2;
      const sweep = s.end - s.start;

      // 获取图片的自定义中心点（相对于图片左上角的坐标）
      const customCenterConfig = imageCenters[s.name];

      let imgX: number, imgY: number, imgSize: number;

    if (Math.abs(sweep - 360) < 0.001) {
      // 情况1：整圆，图片中心直接对齐圆心
      imgSize = R * 2.5; // 无自定义焦点时的边长
      imgX = CX - imgSize / 2;
      imgY = CY - imgSize / 2;

      // 有自定义焦点时，按焦点到四条边的最小距离放大，保证覆盖整圆
      if (customCenterConfig) {
        const [centerX, centerY] = customCenterConfig.center;
        const [originalWidth, originalHeight] = customCenterConfig.size;
        const normCenterX = centerX / originalWidth;
        const normCenterY = centerY / originalHeight;
        const minEdge = Math.min(normCenterX, 1 - normCenterX, normCenterY, 1 - normCenterY);
        imgSize = Math.max(imgSize, R / Math.max(minEdge, 1e-6));
        imgX = CX - normCenterX * imgSize;
        imgY = CY - normCenterY * imgSize;
      }
    } else {
      // 情况2：扇形，图片的自定义中心必须在角平分线上

      if (customCenterConfig) {
        const [centerX, centerY] = customCenterConfig.center;
        const [originalWidth, originalHeight] = customCenterConfig.size;

        // 归一化中心坐标（使用实际图片尺寸）
        const normCenterX = centerX / originalWidth;
        const normCenterY = centerY / originalHeight;

        // 方向向量：polarToCartesian 已经处理了 -90 转换，故角度直接代入
        const dirOf = (deg: number) => {
          const rad = ((deg - 90) * Math.PI) / 180;
          return { x: Math.cos(rad), y: Math.sin(rad) };
        };

        // 需要覆盖的关键点：圆心、圆弧两端点及区间内的四个方向点
        const keyPoints = wedgeKeyPoints(s.start, s.end, R);

        // 焦点位置 = (CX, CY) + t * (dirX, dirY)，对每个关键点求覆盖它所需的最小边长

        const findMinImgSize = (t: number, dirX: number, dirY: number): number => {
          const imgCenterX = CX + t * dirX;
          const imgCenterY = CY + t * dirY;

          let maxImgSize = 0;
          for (const pt of keyPoints) {
            // 点相对于图片中心的偏移
            const dx = pt.x - imgCenterX;
            const dy = pt.y - imgCenterY;

            // 使用 preserveAspectRatio="none"，图片被拉伸成正方形 imgSize × imgSize
            // 点在拉伸后图片中的归一化坐标：
            // nx = normCenterX + dx / imgSize
            // ny = normCenterY + dy / imgSize
            // 要求 0 <= nx <= 1 且 0 <= ny <= 1

            let minImgSizeX = 0;
            if (dx > 0) {
              if (1 - normCenterX > 1e-6) {
                minImgSizeX = dx / (1 - normCenterX);
              } else {
                minImgSizeX = Infinity;
              }
            } else if (dx < 0) {
              if (normCenterX > 1e-6) {
                minImgSizeX = -dx / normCenterX;
              } else {
                minImgSizeX = Infinity;
              }
            }

            let minImgSizeY = 0;
            if (dy > 0) {
              if (1 - normCenterY > 1e-6) {
                minImgSizeY = dy / (1 - normCenterY);
              } else {
                minImgSizeY = Infinity;
              }
            } else if (dy < 0) {
              if (normCenterY > 1e-6) {
                minImgSizeY = -dy / normCenterY;
              } else {
                minImgSizeY = Infinity;
              }
            }

            maxImgSize = Math.max(maxImgSize, minImgSizeX, minImgSizeY);
          }

          return maxImgSize;
        };

        // 沿某方向三分搜索焦点位置，返回所需边长最小的那个位置。
        // t 取 (0.25R, 0.75R)：不取 (0, R) 是不希望焦点落在过于边缘的位置。
        const searchAlong = (dirX: number, dirY: number) => {
          let left = 0.25 * R;
          let right = 0.75 * R;
          const eps = 0.1;

          while (right - left > eps) {
            const m1 = left + (right - left) / 3;
            const m2 = right - (right - left) / 3;
            const size1 = findMinImgSize(m1, dirX, dirY);
            const size2 = findMinImgSize(m2, dirX, dirY);

            if (size1 > size2) {
              left = m1;
            } else {
              right = m2;
            }
          }

          const t = (left + right) / 2;
          return { x: CX + t * dirX, y: CY + t * dirY, size: findMinImgSize(t, dirX, dirY) };
        };

        const midDir = dirOf(mid);
        let best = searchAlong(midDir.x, midDir.y);

        // 按焦点偏移方向选一条四等分线，再做一次三分；结果更优时替换角平分线方案。
        // offsetAxis：水平饼块看纵坐标（焦点偏上/下），竖直饼块看横坐标（焦点偏左/右）。
        const tryQuarterShift = (offsetAxis: "x" | "y") => {
          const norm = offsetAxis === "x" ? normCenterX : normCenterY;
          if (Math.abs(norm - 0.5) <= FOCUS_NORM_SHIFT_DELTA) return;

          const q1 = dirOf(mid - sweep / 4);
          const q2 = dirOf(mid + sweep / 4);
          const low = offsetAxis === "x"
            ? (q1.x <= q2.x ? q1 : q2)
            : (q1.y <= q2.y ? q1 : q2);
          const high = low === q1 ? q2 : q1;
          const quarter = norm < 0.5 ? low : high;

          const alt = searchAlong(quarter.x, quarter.y);
          if (alt.size < best.size) best = alt;
        };

        if (s.pct >= FOCUS_SHIFT_MIN_PCT && s.pct <= FOCUS_SHIFT_MAX_PCT) {
          // 角平分线近水平时竖直方向是紧约束，近竖直时水平方向是紧约束
          const nearHorizontal = Math.min(Math.abs(mid - 90), Math.abs(mid - 270)) <= 45;
          const nearVertical = Math.min(mid, Math.abs(mid - 180), 360 - mid) <= 45;
          if (nearHorizontal) tryQuarterShift("y");
          else if (nearVertical) tryQuarterShift("x");
        }

        imgSize = best.size;
        imgX = best.x - normCenterX * imgSize;
        imgY = best.y - normCenterY * imgSize;


      } else {
        // 没有自定义中心，使用原来的逻辑（质心对齐）
        const alpha = (((s.end - s.start) / 2) * Math.PI) / 180;
        const cDist = alpha > 1e-6 ? (2 / 3) * R * (Math.sin(alpha) / alpha) : (2 / 3) * R;
        const centroid = polarToCartesian(CX, CY, cDist, mid);
        const half = wedgeMaxRadius(centroid, s.start, s.end);
        imgSize = half * 2;
        imgX = centroid.x - half;
        imgY = centroid.y - half;
      }
    }

      const image = el("image", {
        href: imageHref(s.name),
        x: imgX,
        y: imgY,
        width: imgSize,
        height: imgSize,
        preserveAspectRatio: "none", // 拉伸填充，不保持宽高比，确保自定义中心位置精确
        "clip-path": `url(#${clipId})`,
        "pointer-events": "none",
      });
      // 兼容旧属性以防万一
      image.setAttributeNS("http://www.w3.org/1999/xlink", "xlink:href", imageHref(s.name));
      // 加载失败（无对应图片）时移除图片，保留纯色底
      image.addEventListener("error", () => image.remove());
      content.appendChild(image);
    }
  });

  // 渲染子卡组（双层饼图）
  renderArchetypes(content, slices, defs, uid, surface);
  svg.appendChild(content);

  // 引导线标签：每块饼旁标注"名称 数量（占比）"。
  // 单独成组：收边只量这一组，不连带被裁剪的图片
  const leaders = el("g", { class: "pie-leaders" });
  drawLeaderLabels(leaders, slices);
  svg.appendChild(leaders);

  animateSweep(svg, content, defs, leaders, uid);
  return svg;
}

/** 展开动画时长（毫秒） */
const SWEEP_MS = 800;
/** 展开到该进度后，引导线标签开始淡入 */
const SWEEP_LABEL_AT = 0.85;

/**
 * 以扇形裁剪区让饼体从 0° 顺时针展开到 360°，先快后慢。
 * 引导线标签不在饼体内，待展开将尽时再淡入。
 */
function animateSweep(
  svg: SVGSVGElement,
  content: SVGGElement,
  defs: SVGDefsElement,
  leaders: SVGGElement,
  uid: string
): void {
  const full = arcPath(CX, CY, R + 4, 0, 360);
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;

  const clipShape = el("path", { d: arcPath(CX, CY, R + 4, 0, 0) });
  const clip = el("clipPath", { id: `pie-sweep-${uid}` }, [clipShape]);
  defs.appendChild(clip);
  content.setAttribute("clip-path", `url(#pie-sweep-${uid})`);

  leaders.style.opacity = "0";
  leaders.style.transition = "opacity .3s ease";

  const start = performance.now();
  let labelsShown = false;
  const frame = (now: number) => {
    // 视图已切换时停止，避免空转
    if (!svg.isConnected) return;
    const t = Math.min(1, (now - start) / SWEEP_MS);
    const eased = 1 - Math.pow(1 - t, 3); // easeOutCubic
    clipShape.setAttribute("d", arcPath(CX, CY, R + 4, 0, eased * 360));
    if (!labelsShown && eased >= SWEEP_LABEL_AT) {
      labelsShown = true;
      leaders.style.opacity = "1";
    }
    if (t < 1) {
      requestAnimationFrame(frame);
    } else {
      clipShape.setAttribute("d", full);
      leaders.style.opacity = "1";
    }
  };
  requestAnimationFrame(frame);
}

/** 渲染子卡组在外圈 (0.8R 到 R) */
function renderArchetypes(
  svg: SVGGElement,
  slices: Slice[],
  defs: SVGDefsElement,
  uid: string,
  surface: string
): void {
  const innerR = 0.8 * R;
  const outerR = R;
  const archetypeImgR = 0.9 * R; // 子卡组图片中心距离圆心的距离

  slices.forEach((parentSlice, sliceIdx) => {
    if (!parentSlice.archetypes || parentSlice.archetypes.length === 0) {
      return; // 没有子卡组，跳过
    }

    const archetypeTotal = parentSlice.archetypes.reduce((sum, arch) => sum + arch.num, 0);

    // 子卡组占据父卡组的末尾部分
    // 父卡组总角度
    const parentSweep = parentSlice.end - parentSlice.start;
    // 子卡组总角度 = 父卡组角度 * (子卡组总数 / 父卡组总数)
    const archetypeSweep = parentSweep * (archetypeTotal / parentSlice.num);
    // 子卡组起始角度 = 父卡组结束角度 - 子卡组总角度
    const archetypeStartAngle = parentSlice.end - archetypeSweep;

    let currentAngle = archetypeStartAngle;

    // 边界线向内偏移的角度（度）
    const angleOffset = 0.2;

    parentSlice.archetypes.forEach((archetype, archIdx) => {
      const archPct = archetype.num / archetypeTotal;
      const archSweep = archetypeSweep * archPct;
      const archStart = currentAngle;
      const archEnd = currentAngle + archSweep;

      // 创建子卡组的环形扇区路径
      const archPath = arcRingPath(CX, CY, innerR, outerR, archStart, archEnd);

      // 裁剪路径
      const clipId = `archetype-${uid}-${sliceIdx}-${archIdx}`;
      const clip = el("clipPath", { id: clipId });
      clip.appendChild(el("path", { d: archPath }));
      defs.appendChild(clip);

      // 子卡组图片
      const archMid = (archStart + archEnd) / 2;
      const customCenterConfig = imageCenters[archetype.name];

      if (customCenterConfig) {
        const [centerX, centerY] = customCenterConfig.center;
        const [originalWidth, originalHeight] = customCenterConfig.size;

        const normCenterX = centerX / originalWidth;
        const normCenterY = centerY / originalHeight;

        // 子卡组图片中心位于角平分线上的 0.9R 处
        const imgCenterPos = polarToCartesian(CX, CY, archetypeImgR, archMid);

        // 计算需要覆盖的关键点：环形扇区的所有顶点和边界采样点
        const keyPoints = [
          polarToCartesian(CX, CY, innerR, archStart),
          polarToCartesian(CX, CY, innerR, archEnd),
          polarToCartesian(CX, CY, outerR, archStart),
          polarToCartesian(CX, CY, outerR, archEnd),
        ];

        // 在内弧和外弧上采样
        const numSamples = 10;
        for (let i = 1; i < numSamples; i++) {
          const angle = archStart + (archEnd - archStart) * (i / numSamples);
          keyPoints.push(polarToCartesian(CX, CY, innerR, angle));
          keyPoints.push(polarToCartesian(CX, CY, outerR, angle));
        }

        // 计算所需的最小图片尺寸
        let maxImgSize = 0;
        for (const pt of keyPoints) {
          const dx = pt.x - imgCenterPos.x;
          const dy = pt.y - imgCenterPos.y;

          let minImgSizeX = 0;
          if (dx > 0) {
            if (1 - normCenterX > 1e-6) {
              minImgSizeX = dx / (1 - normCenterX);
            } else {
              minImgSizeX = Infinity;
            }
          } else if (dx < 0) {
            if (normCenterX > 1e-6) {
              minImgSizeX = -dx / normCenterX;
            } else {
              minImgSizeX = Infinity;
            }
          }

          let minImgSizeY = 0;
          if (dy > 0) {
            if (1 - normCenterY > 1e-6) {
              minImgSizeY = dy / (1 - normCenterY);
            } else {
              minImgSizeY = Infinity;
            }
          } else if (dy < 0) {
            if (normCenterY > 1e-6) {
              minImgSizeY = -dy / normCenterY;
            } else {
              minImgSizeY = Infinity;
            }
          }

          maxImgSize = Math.max(maxImgSize, minImgSizeX, minImgSizeY);
        }

        const imgSize = maxImgSize;
        const imgX = imgCenterPos.x - normCenterX * imgSize;
        const imgY = imgCenterPos.y - normCenterY * imgSize;

        const image = el("image", {
          href: imageHref(archetype.name),
          x: imgX,
          y: imgY,
          width: imgSize,
          height: imgSize,
          preserveAspectRatio: "none",
          "clip-path": `url(#${clipId})`,
          "pointer-events": "none",
        });
        image.setAttributeNS("http://www.w3.org/1999/xlink", "xlink:href", imageHref(archetype.name));
        image.addEventListener("error", () => image.remove());
        svg.appendChild(image);
      }

      // 绘制子卡组分隔线（白色）
      // 条件1：不是第一个子卡组 - 绘制左边界
      // 条件2：是第一个子卡组但子卡组总数 < 父卡组总数 - 绘制左边界（与父卡组非边界的分隔）
      // 条件3：是第一个子卡组且 archetypeTotal == parentSlice.num - 绘制左边界（与父卡组边界重合）
      if (archIdx > 0 || archetypeTotal < parentSlice.num || (archIdx === 0 && archetypeTotal === parentSlice.num)) {
        // 判断是否与父卡组边界重合（第一个子卡组且占满父卡组）
        const isAtParentBoundary = (archIdx === 0 && archetypeTotal === parentSlice.num);
        // 如果与父卡组边界重合，向内偏移；否则不偏移
        const angleToUse = isAtParentBoundary ? archStart + angleOffset : archStart;
        const lineStart = polarToCartesian(CX, CY, innerR, angleToUse);
        const lineEnd = polarToCartesian(CX, CY, outerR, angleToUse);
        const separatorLine = el("line", {
          x1: lineStart.x,
          y1: lineStart.y,
          x2: lineEnd.x,
          y2: lineEnd.y,
          stroke: surface,
          "stroke-width": 1,
          "stroke-linejoin": "round",
        });
        svg.appendChild(separatorLine);
      }

      // 如果是最后一个子卡组，绘制右边界（与父卡组边界重合）
      if (archIdx === parentSlice.archetypes!.length - 1) {
        // 最后一个子卡组的右边界总是与父卡组边界重合，向内偏移
        const angleToUse = archEnd - angleOffset;
        const lineStart = polarToCartesian(CX, CY, innerR, angleToUse);
        const lineEnd = polarToCartesian(CX, CY, outerR, angleToUse);
        const separatorLine = el("line", {
          x1: lineStart.x,
          y1: lineStart.y,
          x2: lineEnd.x,
          y2: lineEnd.y,
          stroke: surface,
          "stroke-width": 1,
          "stroke-linejoin": "round",
        });
        svg.appendChild(separatorLine);
      }

      currentAngle = archEnd;
    });

    // 绘制子卡组区域的内圈边界线（白色圆弧，只是圆弧不是扇形）
    const innerArcStart = polarToCartesian(CX, CY, innerR, archetypeStartAngle);
    const innerArcEnd = polarToCartesian(CX, CY, innerR, parentSlice.end);
    const largeArc = (parentSlice.end - archetypeStartAngle) > 180 ? 1 : 0;
    const innerArcPath = `M ${innerArcStart.x} ${innerArcStart.y} A ${innerR} ${innerR} 0 ${largeArc} 1 ${innerArcEnd.x} ${innerArcEnd.y}`;
    const innerArcLine = el("path", {
      d: innerArcPath,
      fill: "none",
      stroke: surface,
      "stroke-width": 1,
      "stroke-linejoin": "round",
    });
    svg.appendChild(innerArcLine);
  });
}

/** 圆周上四个坐标轴方向的角度（0° 在正上方，顺时针） */
const CARDINAL_ANGLES = [0, 90, 180, 270];

/**
 * 覆盖扇形所需的关键点：圆心、圆弧两端点，以及落在圆弧角度区间内的四个方向点。
 * 半径上的坐标关于半径线性，圆弧上的坐标是正弦、余弦型函数，各方向的极值只可能
 * 出现在这些点上，因此覆盖这些点即可保证整个扇形落入图片内。
 */
function wedgeKeyPoints(
  startAngle: number,
  endAngle: number,
  radius: number
): Array<{ x: number; y: number }> {
  const points = [
    { x: CX, y: CY },
    polarToCartesian(CX, CY, radius, startAngle),
    polarToCartesian(CX, CY, radius, endAngle),
  ];
  for (const angle of CARDINAL_ANGLES) {
    // 角度区间可能超出 0–360，按整圈展开后取落在区间内的方向点
    const first = Math.ceil((startAngle - angle) / 360);
    const last = Math.floor((endAngle - angle) / 360);
    for (let k = first; k <= last; k++) {
      points.push(polarToCartesian(CX, CY, radius, angle + k * 360));
    }
  }
  return points;
}

/** 从给定中心点到扇形所有边界点的最大距离（含圆心尖端与外弧采样），用于保证完全覆盖 */
function wedgeMaxRadius(
  from: { x: number; y: number },
  startAngle: number,
  endAngle: number
): number {
  const dist = (x: number, y: number) => Math.hypot(x - from.x, y - from.y);
  let max = dist(CX, CY); // 扇形尖端（圆心）
  const steps = 24;
  for (let k = 0; k <= steps; k++) {
    const a = startAngle + ((endAngle - startAngle) * k) / steps;
    const p = polarToCartesian(CX, CY, R, a);
    max = Math.max(max, dist(p.x, p.y));
  }
  return max;
}

const INK_PRIMARY = () =>
  getComputedStyle(document.documentElement).getPropertyValue("--text-primary").trim() ||
  "#0b0b0b";
const INK_SECONDARY = () =>
  getComputedStyle(document.documentElement).getPropertyValue("--text-secondary").trim() ||
  "#52514e";

/** 在每个饼块外侧用引导线引出文字标签，全部挂在给定的分组里 */
function drawLeaderLabels(group: SVGGElement, slices: Slice[]): void {
  const leader = INK_SECONDARY();
  for (const s of slices) {
    const mid = (s.start + s.end) / 2;
    const right = mid <= 180; // 右半区标签朝右，左半区朝左
    // 引导线：从饼块边缘 -> 拐点 -> 水平延伸
    const p0 = polarToCartesian(CX, CY, R, mid);
    const p1 = polarToCartesian(CX, CY, R + LEADER_RADIAL, mid);
    const p2x = right ? p1.x + LEADER_HORIZ : p1.x - LEADER_HORIZ;
    const textX = right ? p2x + LABEL_GAP : p2x - LABEL_GAP;

    group.appendChild(
      el("polyline", {
        points: `${p0.x.toFixed(1)},${p0.y.toFixed(1)} ${p1.x.toFixed(1)},${p1.y.toFixed(
          1
        )} ${p2x.toFixed(1)},${p1.y.toFixed(1)}`,
        fill: "none",
        stroke: leader,
        "stroke-width": 1,
        opacity: 0.6,
      })
    );
    group.appendChild(
      el("circle", { cx: p0.x, cy: p0.y, r: 2.5, fill: s.color })
    );

    // 名称行
    const nameText = el(
      "text",
      {
        x: textX,
        y: p1.y - 6,
        "text-anchor": right ? "start" : "end",
        "dominant-baseline": "central",
        fill: INK_PRIMARY(),
        "font-size": NAME_FONT,
        "font-weight": 600,
      },
      [deckName(s.name)]
    );
    // 数量与占比行
    const valText = el(
      "text",
      {
        x: textX,
        y: p1.y + 10,
        "text-anchor": right ? "start" : "end",
        "dominant-baseline": "central",
        fill: leader,
        "font-size": SUB_FONT,
      },
      [`${s.num}（${(s.pct * 100).toFixed(1)}%）`]
    );
    group.appendChild(nameText);
    group.appendChild(valText);

    // 如果有子卡组，添加第三行
    if (s.archetypes && s.archetypes.length > 0) {
      const gap = t("pieChart.archetypeGap");
      const archetypeParts = s.archetypes.map(
        (arch) => `${deckName(arch.name)}${gap}${deckName(s.name)} ${arch.num}`
      );
      const lines = wrapArchetypeParts(archetypeParts, t("pieChart.archetypeSeparator"));
      const archetypeLine = el("text", {
        x: textX,
        y: p1.y + 26,
        "text-anchor": right ? "start" : "end",
        "dominant-baseline": "central",
        fill: leader,
        "font-size": SUB_FONT,
      });
      lines.forEach((line, i) => {
        archetypeLine.appendChild(
          el("tspan", i === 0 ? { x: textX } : { x: textX, dy: ARCHETYPE_LINE_HEIGHT }, [line])
        );
      });
      group.appendChild(archetypeLine);
    }
  }
}

/** 文字宽度测量用的画布上下文，按子卡组行字号初始化一次 */
let measureCtx: CanvasRenderingContext2D | null = null;

/** 估算一行文字的渲染宽度 */
function textWidth(text: string): number {
  if (!measureCtx) {
    measureCtx = document.createElement("canvas").getContext("2d");
    if (measureCtx) {
      const family = getComputedStyle(document.body).fontFamily || "sans-serif";
      measureCtx.font = `${SUB_FONT}px ${family}`;
    }
  }
  return measureCtx ? measureCtx.measureText(text).width : text.length * SUB_FONT;
}

/**
 * 将子卡组各段排成若干行，仅在分隔符处断行；除末行外分隔符留在行尾。
 * 单段本身超宽时不拆。
 */
function wrapArchetypeParts(parts: string[], separator: string): string[] {
  const lines: string[] = [];
  let line = "";
  for (const part of parts) {
    const candidate = line ? line + separator + part : part;
    if (line && textWidth(candidate) > ARCHETYPE_LINE_MAX) {
      lines.push(line + separator);
      line = part;
    } else {
      line = candidate;
    }
  }
  if (line) lines.push(line);
  return lines;
}

/**
 * 按标签的实测范围给画布收边，裁掉多余的空白。
 * 同一场比赛的几张饼图一起量、取最宽的一张，幅面与缩放才一致；须在挂上 DOM 之后调用。
 */
function cropPies(container: HTMLElement): void {
  const items: Array<{ svg: SVGSVGElement; box: DOMRect }> = [];
  for (const svg of Array.from(container.querySelectorAll<SVGSVGElement>(".pie-wrap svg"))) {
    const labels = svg.querySelector<SVGGElement>(".pie-leaders");
    const box = labels?.getBBox();
    // 量不到时整组作罢，保留基准画布
    if (!box || (box.width === 0 && box.height === 0)) return;
    items.push({ svg, box });
  }
  if (items.length === 0) return;

  // 两侧取对称值，饼圆才不偏离画布中心
  let halfW = R;
  for (const item of items) {
    halfW = Math.max(halfW, CX - item.box.x, item.box.x + item.box.width - CX);
  }
  halfW += CROP_PAD;

  for (const item of items) {
    const halfH = Math.max(R, CY - item.box.y, item.box.y + item.box.height - CY) + CROP_PAD;
    item.svg.setAttribute("viewBox", `${CX - halfW} ${CY - halfH} ${halfW * 2} ${halfH * 2}`);
    // 上限＝自然尺寸；页面变窄时照旧整块等比缩小
    item.svg.style.maxWidth = `${halfW * 2}px`;
  }
}

function othersColor(): string {
  return (
    getComputedStyle(document.documentElement).getPropertyValue("--muted").trim() || "#898781"
  );
}

/** 卡组对应背景图路径（PIC_DIR 下按卡组名查找） */
function imageHref(name: string): string {
  return `${PIC_DIR}${encodeURIComponent(name)}.webp`;
}
