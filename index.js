/*!
 * 标题批量调整 (siyuan-batch-heading-adjust)
 * ---------------------------------------------------------------
 * 思源笔记插件：对标题块做批量级别调整，作用范围是「整篇文档」或「当前选中的标题块」。
 *
 * 处理范围 scope：
 *   doc       ：当前活动文档内的所有标题块（默认，原行为）
 *   selection ：只处理「打开面板那一刻」编辑器里选中的块中含有的标题块
 *
 * 选区的处理方式（关键设计）：
 *   1. 插件在后台监听选区（mouseup / keyup / selectionchange，焦点不在编辑器里的忽略），
 *      用户选完块就把选区缓存下来
 *   2. 打开面板时一次性定下本次要处理的块：现场读得到用现场，读不到用刚缓存的（10 分钟内、同文档）
 *   3. 面板里把这批块灰显出来（只读、不可操作），切换「整篇文档 / 仅选中块」只切数据源，
 *      不再回编辑器读选区 —— 面板一打开焦点就跑了，再读必然读空
 *   4. 要换选区就关掉面板、重新选好再打开
 *
 * 模式一 fixed  ：把范围内的标题块统一设置为指定等级 H1~H6
 * 模式二 offset ：把范围内的标题块按偏移步数整体升降级，边界钳位（<H1 保持 H1，>H6 保持 H6）
 *
 * 设计约束（与需求一致）：
 *   1. 只读取每个标题块自身的级别（subtype = h1~h6），不看块的父子嵌套关系，不做树形大纲对齐
 *   2. 只处理块类型为「标题」的块，普通段落不会因为写了 # 号而被处理
 *   3. 批量修改合并进同一个事务（一次 /api/transactions 调用），并保存内存快照支持「撤销上次调整」
 *   4. 处理范围只改变「待处理标题块从哪来」，等级计算、DOM 改写、事务、快照全部复用同一套逻辑
 *
 * 实现要点（已在本机 思源 3.9.0 实测验证）：
 *   - SQL 中标题块 type = 'h'，级别在 subtype 字段（h1~h6）
 *   - 不能用 /api/attr/setBlockAttrs({level: n})，那只会往 IAL 里写一个无效属性，
 *     真正的改级别方式是：取块 DOM → 改写开标签的 data-subtype 与 class → 走 /api/transactions 的 update 操作
 *
 * License: MIT
 */

const {
    Plugin,
    Dialog,
    Setting,
    showMessage,
    getActiveEditor,
    fetchSyncPost,
} = require("siyuan");

/* ============================== 常量 ============================== */

/** 配置文件（保存在 data/storage/petal/<plugin>/config.json） */
const CONFIG_FILE = "config.json";

/** 默认配置 */
const DEFAULT_CONFIG = {
    mode: "fixed",  // fixed = 模式一统一等级；offset = 模式二偏移升降
    level: 2,       // 模式一的目标等级 1~6
    offset: 1,      // 模式二的偏移步数 -5~5，正数表示降级（数字变大）
    scope: "doc",   // doc = 整篇文档；selection = 仅选中块
};

/** 处理范围取值 */
const SCOPE_DOC = "doc";
const SCOPE_SELECTION = "selection";

/** 块类型 → 面板上显示的中文名（只用于「捕获到哪些块」的灰显列表） */
const BLOCK_TYPE_LABEL = {
    NodeHeading: "标题",
    NodeParagraph: "段落",
    NodeList: "列表",
    NodeListItem: "列表项",
    NodeBlockquote: "引述",
    NodeCodeBlock: "代码块",
    NodeTable: "表格",
    NodeMathBlock: "公式块",
    NodeSuperBlock: "超级块",
    NodeThematicBreak: "分隔线",
    NodeHTMLBlock: "HTML 块",
    NodeIFrame: "嵌入",
    NodeVideo: "视频",
    NodeAudio: "音频",
    NodeWidget: "挂件",
};

/** 选区缓存有效期（毫秒）：打开面板时最多接受这么久之前捕获的选区 */
const SELECTION_TTL = 10 * 60 * 1000;

const MIN_LEVEL = 1;
const MAX_LEVEL = 6;
const MIN_OFFSET = -5;
const MAX_OFFSET = 5;

/** 顶栏按钮图标（通过 addIcons 注册为 symbol，再按 id 使用） */
const ICON_ID = "iconBatchHeadingAdjust";
const ICON_SVG = `<symbol id="${ICON_ID}" viewBox="0 0 32 32">
<path d="M2 6h4v20H2zM12 6h4v20h-4zM2 14h14v4H2z"></path>
<path d="M24 4l6 7h-4v4h-4v-4h-4z"></path>
<path d="M24 28l6-7h-4v-4h-4v4h-4z"></path>
</symbol>`;

/** 面板样式（只注入一次，类名统一 bha- 前缀，避免污染主题） */
const STYLE_ID = "bha-style";
const PANEL_CSS = `
.bha{display:flex;flex-direction:column;gap:14px;font-size:14px;}
.bha-doc{color:var(--b3-theme-on-surface);background:var(--b3-theme-surface-lighter);
  border-radius:6px;padding:8px 10px;line-height:1.6;font-size:13px;}
.bha-doc b{color:var(--b3-theme-primary);}
/* 当前文档名称：红色 + 加粗 + 放大（面板与确认弹窗共用） */
.bha-doc-title{color:var(--b3-theme-error,#d23f31)!important;font-weight:700!important;font-size:16px!important;}
.bha-block{border:1px solid var(--b3-border-color);border-radius:6px;padding:10px 12px;display:flex;flex-direction:column;gap:10px;}
.bha-block.is-active{border-color:var(--b3-theme-primary);}
.bha-mode{display:flex;align-items:center;gap:8px;font-weight:600;cursor:pointer;}
.bha-mode input{cursor:pointer;margin:0;}
.bha-row{display:flex;align-items:center;gap:8px;padding-left:24px;flex-wrap:wrap;color:var(--b3-theme-on-surface);}
.bha-row.is-disabled{opacity:.45;}
.bha-row .b3-select{width:110px;}
.bha-row .b3-text-field{width:90px;}
.bha-unit{color:var(--b3-theme-on-surface-variant);font-size:12px;}
.bha-hint{color:var(--b3-theme-on-surface-variant);font-size:12px;line-height:1.6;}
.bha-actions{display:flex;gap:8px;justify-content:flex-end;align-items:center;}
.bha-actions .bha-grow{flex:1;}
.bha-stat{display:flex;flex-direction:column;gap:8px;}
.bha-stat-row{display:flex;justify-content:space-between;border-bottom:1px dashed var(--b3-border-color);padding-bottom:6px;}
.bha-stat-row:last-child{border-bottom:none;}
.bha-stat-num{font-weight:600;color:var(--b3-theme-primary);}
.bha-stat-row .bha-doc-title{max-width:66%;text-align:right;word-break:break-all;line-height:1.4;}
.bha-warn{color:var(--b3-theme-error);font-size:12px;}
/* 处理范围（整篇文档 / 仅选中块）+ 打开面板时捕获到的块（灰显只读） */
.bha-scope-head{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;}
.bha-scope-title{font-weight:600;}
.bha-scope-radios{display:flex;align-items:center;gap:18px;flex-wrap:wrap;padding-left:2px;}
.bha-scope-radios .bha-mode{font-weight:400;}
.bha-capture{background:var(--b3-theme-surface-lighter);border-radius:6px;padding:8px 10px;
  display:flex;flex-direction:column;gap:6px;user-select:none;cursor:default;}
.bha-cap-head{font-size:12px;color:var(--b3-theme-on-surface-variant);}
.bha-cap-head b{color:var(--b3-theme-primary);font-weight:600;}
.bha-cap-list{display:flex;flex-direction:column;gap:4px;max-height:130px;overflow:auto;}
.bha-cap-item{display:flex;align-items:baseline;gap:8px;font-size:12px;color:var(--b3-theme-on-surface-variant);}
.bha-cap-tag{flex:0 0 auto;padding:0 5px;border-radius:3px;background:var(--b3-theme-surface);
  border:1px solid var(--b3-border-color);font-size:11px;line-height:16px;}
.bha-cap-text{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.bha-cap-more,.bha-cap-other{font-size:11px;color:var(--b3-theme-on-surface-variant);opacity:.75;}
.bha-cap-diag{font-size:11px;line-height:1.5;color:var(--b3-theme-on-surface-variant);opacity:.6;word-break:break-all;user-select:text;}
`;

/* ============================== 纯函数（便于单测） ============================== */

/**
 * 把任意数字钳位到 [1,6]
 * @param {number} v
 * @returns {number}
 */
function clampLevel(v) {
    return Math.min(MAX_LEVEL, Math.max(MIN_LEVEL, v));
}

/**
 * 把块 subtype（h1~h6）解析为数字级别，非法返回 0
 * @param {string} subtype
 * @returns {number}
 */
function parseSubtype(subtype) {
    const m = /^h([1-6])$/.exec(String(subtype || "").trim());
    return m ? Number(m[1]) : 0;
}

/**
 * 计算调整方案（不做任何写操作，纯计算，用于预览统计）
 *
 * 规则：
 *   - fixed 模式：目标级别恒等于 config.level
 *   - offset 模式：目标级别 = clamp(自身级别 + offset)，越界即被钳位
 *   - 目标级别与自身级别相同的标题计为「不变」
 *
 * @param {Array<{id:string, level:number}>} headings 文档内全部标题块
 * @param {{mode:string, level:number, offset:number}} config
 * @returns {{total:number, changed:Array, unchanged:number, clamped:number, clampedUnchanged:number}}
 */
function computePlan(headings, config) {
    const isFixed = config.mode === "fixed";
    const target = isFixed ? clampLevel(config.level) : 0;
    const offset = isFixed ? 0 : Math.trunc(config.offset);

    const changed = [];
    let unchanged = 0;
    let clamped = 0;          // 触达边界的标题数（候选值越界）
    let clampedUnchanged = 0; // 触达边界且结果与原来相同（真正“碰到边界动不了”的）

    for (const h of headings) {
        const from = h.level;
        let to;
        if (isFixed) {
            to = target;
        } else {
            const candidate = from + offset;
            if (candidate < MIN_LEVEL || candidate > MAX_LEVEL) {
                clamped++;
            }
            to = clampLevel(candidate);
        }

        if (to === from) {
            unchanged++;
            if (!isFixed && (from + offset) !== from) {
                // 本来要变，但被边界卡住
                clampedUnchanged++;
            }
        } else {
            changed.push({ id: h.id, from, to });
        }
    }

    return {
        total: headings.length,
        changed,
        unchanged,
        clamped,
        clampedUnchanged,
    };
}

/**
 * 把字符串里的 HTML 特殊字符转义，避免文档名里的 < > & 破坏弹窗结构
 * @param {string} str
 * @returns {string}
 */
function escapeHtml(str) {
    return String(str == null ? "" : str)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
}

/**
 * 改写标题块 DOM 的级别：只动开标签里的 data-subtype 和 class，块内行内格式原样保留
 *
 * 原始 DOM 形如：
 * <div data-subtype="h2" data-node-id="xxx" data-type="NodeHeading" class="h2" updated="...">
 *   <div contenteditable="true">标题文字</div><div class="protyle-attr"></div>
 * </div>
 *
 * @param {string} dom 原始块 DOM
 * @param {number} level 目标级别
 * @returns {string|null} 新的 DOM；无法识别时返回 null
 */
function rewriteHeadingDom(dom, level) {
    if (typeof dom !== "string" || !dom) return null;
    const end = dom.indexOf(">");
    if (end < 0) return null;

    const openTag = dom.slice(0, end + 1);
    const rest = dom.slice(end + 1);

    // 只替换开标签内的这两个属性，避免误伤块内文字
    const newOpenTag = openTag
        .replace(/data-subtype="h[1-6]"/, `data-subtype="h${level}"`)
        .replace(/class="h[1-6]"/, `class="h${level}"`);

    if (newOpenTag === openTag) return null;
    return newOpenTag + rest;
}

/* ============================== 选区捕获（DOM 层） ============================== */

/**
 * 拿浏览器当前选区（面板打开后它通常还在，别指望 protyle.toolbar.range）
 * @returns {Range|null}
 */
function getWindowRange() {
    try {
        const sel = window.getSelection();
        if (sel && sel.rangeCount > 0) return sel.getRangeAt(0);
    } catch (e) {
        // 忽略
    }
    return null;
}

/**
 * 从节点往上找它所在的编辑区（.protyle-wysiwyg）
 *
 * 这是整块逻辑的关键：不去猜「第几个 .protyle-wysiwyg 才是当前编辑器」，
 * 而是从选区所在节点反推 —— 焦点被弹窗抢走也不会认错编辑器。
 *
 * @param {Node|null} node
 * @returns {HTMLElement|null}
 */
function editorElOfNode(node) {
    let el = node;
    while (el && el.nodeType === 3) el = el.parentElement || el.parentNode;
    let hops = 0;
    while (el && el !== document.body && hops++ < 80) {
        if (el.classList) {
            if (el.classList.contains("protyle-wysiwyg")) return el;
            if (el.classList.contains("protyle")) return null; // 走到了编辑器外壳还没命中 wysiwyg，说明不在正文里
        }
        el = el.parentElement || el.parentNode;
    }
    return null;
}

/** 取一个可用的选区：浏览器选区优先，退回思源内部记录的那份（都必须在正文编辑区里） */
function getUsableRange(protyle) {
    const r1 = getWindowRange();
    if (r1 && editorElOfNode(r1.startContainer)) return r1;

    try {
        const r2 = protyle && protyle.toolbar ? protyle.toolbar.range : null;
        if (r2 && typeof r2.intersectsNode === "function" && editorElOfNode(r2.startContainer)) return r2;
    } catch (e) {
        // 忽略
    }
    return null;
}

/** 页面上哪个编辑区里有块级多选（没有就返回 null） */
function pickEditorWithBlockSelect() {
    if (typeof document === "undefined" || typeof document.querySelectorAll !== "function") return null;
    const list = document.querySelectorAll(".protyle-wysiwyg");
    for (let i = 0; i < list.length; i++) {
        const el = list[i];
        if (el.querySelector && el.querySelector(".protyle-wysiwyg--select")) return el;
    }
    return null;
}

/** 从块列表里挑出标题块 */
function pickHeadings(blocks) {
    return blocks.filter((b) => b.level >= MIN_LEVEL && b.level <= MAX_LEVEL);
}

/** 按 id 去重，保持原顺序 */
function dedupeBlocks(blocks) {
    const seen = new Set();
    const out = [];
    blocks.forEach((b) => {
        if (!b || !b.id || seen.has(b.id)) return;
        seen.add(b.id);
        out.push(b);
    });
    return out;
}

/**
 * 读出编辑器里「当前选中的块」快照（按文档顺序）
 *
 * 判定顺序：
 *   1. 有非折叠的文本选区 → 用 Range 求交，只取最内层块（父块/子块不重复计数）
 *   2. 有块级多选（拖块标 / Shift 点选 / Ctrl+A）→ 用 .protyle-wysiwyg--select
 *   3. 只有光标（折叠选区）→ 只算光标所在的那一个块
 *
 * @param {Object|null} protyle 思源编辑器实例（拿不到也没关系，会从 DOM 反推）
 * @returns {{blocks:Array, headings:Array, caret:boolean}}
 */
function readSelectionSnapshot(protyle) {
    const emptySnap = { blocks: [], headings: [], caret: false };

    const range = getUsableRange(protyle);
    const hostFromRange = range ? editorElOfNode(range.startContainer) : null;
    const host = hostFromRange
        || pickEditorWithBlockSelect()
        || ((protyle && protyle.wysiwyg && protyle.wysiwyg.element) || null);

    if (!host || typeof host.querySelectorAll !== "function") return emptySnap;

    const blockSelected = collectBlockSelectedEls(host);
    const hasTextSelection = !!(range && hostFromRange && !range.collapsed);

    // ① 文本划选优先：用户眼睛看到的那片蓝色高亮就是他想要的
    if (hasTextSelection) {
        const blocks = dedupeBlocks(innermostBlocksInRange(hostFromRange, range).map(describeBlock));
        if (blocks.length) return { blocks, headings: pickHeadings(blocks), caret: false };
        // 划选没落到任何块上（比如划到空白处），继续往下走，别把块多选也一起丢了
    }

    // ② 块级多选（拖块标 / Shift 点选 / Ctrl+A）
    if (blockSelected.length) {
        const blocks = dedupeBlocks(blockSelected.map(describeBlock));
        return { blocks, headings: pickHeadings(blocks), caret: false };
    }

    // ③ 只有光标
    if (range && hostFromRange && range.collapsed) {
        const el = closestBlockEl(range.startContainer, hostFromRange);
        const blocks = el ? dedupeBlocks([describeBlock(el)]) : [];
        return { blocks, headings: pickHeadings(blocks), caret: true };
    }

    return emptySnap;
}

/** 取块级多选元素，按文档顺序返回（类名打在子元素上时往上找最近的块） */
function collectBlockSelectedEls(editorEl) {
    const ids = new Set();
    editorEl.querySelectorAll(".protyle-wysiwyg--select").forEach((el) => {
        let id = el.getAttribute ? el.getAttribute("data-node-id") : "";
        if (!id && typeof el.closest === "function") {
            const host = el.closest("[data-node-id]");
            id = host ? host.getAttribute("data-node-id") : "";
        }
        if (id) ids.add(id);
    });
    if (!ids.size) return [];

    const out = [];
    editorEl.querySelectorAll("[data-node-id]").forEach((el) => {
        const id = el.getAttribute ? el.getAttribute("data-node-id") : "";
        if (id && ids.has(id) && out.indexOf(el) < 0) out.push(el);
    });
    // 兜底：块没在 DOM 里（虚拟渲染/折叠）时，直接用命中的元素
    if (!out.length) {
        editorEl.querySelectorAll(".protyle-wysiwyg--select").forEach((el) => {
            if (el.getAttribute && el.getAttribute("data-node-id")) out.push(el);
        });
    }
    return out;
}

/** 找出与文本选区相交的最内层块（父块被子块命中时剔除父块） */
function innermostBlocksInRange(editorEl, range) {
    const hits = [];
    editorEl.querySelectorAll("[data-node-id]").forEach((el) => {
        try {
            if (range.intersectsNode(el)) hits.push(el);
        } catch (e) {
            // intersectsNode 遇到失效节点会抛，忽略
        }
    });
    return hits.filter((el) => !hits.some((other) => other !== el && el.contains(other)));
}

/** 从节点往上找最近的块元素（到编辑区根为止） */
function closestBlockEl(node, stopEl) {
    let el = node;
    // 光标常常落在文本节点上，先上浮到元素
    while (el && el.nodeType === 3) el = el.parentElement || el.parentNode;
    while (el && el !== stopEl) {
        if (el.getAttribute && el.getAttribute("data-node-id")) return el;
        el = el.parentElement || el.parentNode;
    }
    return null;
}

/** 块的展示信息：id / 类型 / 标题级别 / 一行文字 */
function describeBlock(el) {
    const get = (k) => (el && el.getAttribute ? el.getAttribute(k) || "" : "");
    const type = get("data-type");
    const subtype = get("data-subtype");
    const raw = (el && el.textContent ? el.textContent : "").replace(/\s+/g, " ").trim();
    return {
        id: get("data-node-id"),
        type,
        subtype,
        level: parseSubtype(subtype),
        text: raw.length > 46 ? raw.slice(0, 46) + "…" : raw,
        typeLabel: BLOCK_TYPE_LABEL[type] || "块",
    };
}

/**
 * 一行诊断信息：面板显示「未捕获到选中块」时，用来判断到底卡在哪一步
 * @returns {string}
 */
function describeSelectionDiag() {
    const parts = [];
    try {
        const sel = window.getSelection();
        parts.push(`选区数=${sel ? sel.rangeCount : "无"}`);
        if (sel && sel.rangeCount > 0) {
            const r = sel.getRangeAt(0);
            parts.push(r.collapsed ? "折叠" : "非折叠");
            parts.push(`在编辑区内=${editorElOfNode(r.startContainer) ? "是" : "否"}`);
        }
    } catch (e) {
        parts.push("选区读取异常");
    }
    try {
        parts.push(`块多选=${document.querySelectorAll(".protyle-wysiwyg--select").length}`);
        parts.push(`编辑区=${document.querySelectorAll(".protyle-wysiwyg").length}`);
    } catch (e) {
        // 忽略
    }
    return parts.join(" · ");
}

/* ============================== 内核接口封装 ============================== */

/**
 * 查询指定文档内所有标题块（含嵌套在其他容器块里的标题）
 * @param {string} docId 文档块 ID
 * @returns {Promise<Array<{id:string, level:number, subtype:string}>>}
 */
async function queryHeadingBlocks(docId) {
    // 注意：思源 SQL 中标题块 type = 'h'（不是 'heading'），级别在 subtype
    const stmt = `SELECT id, subtype FROM blocks WHERE type = 'h' AND root_id = '${docId}'`;
    const res = await fetchSyncPost("/api/query/sql", { stmt });
    if (!res || res.code !== 0) {
        throw new Error(`查询标题块失败：${(res && res.msg) || "未知错误"}`);
    }
    const list = Array.isArray(res.data) ? res.data : [];
    const out = [];
    for (const row of list) {
        const level = parseSubtype(row.subtype);
        if (level >= MIN_LEVEL && level <= MAX_LEVEL) {
            out.push({ id: row.id, level, subtype: row.subtype });
        }
    }
    return out;
}

/**
 * 读取文档标题（用于面板展示），失败时退回文档 ID
 * @param {string} docId
 * @returns {Promise<string>}
 */
async function queryDocTitle(docId) {
    try {
        const res = await fetchSyncPost("/api/query/sql", {
            stmt: `SELECT content FROM blocks WHERE id = '${docId}'`,
        });
        if (res && res.code === 0 && res.data && res.data[0] && res.data[0].content) {
            return res.data[0].content;
        }
    } catch (e) {
        // 忽略，走兜底
    }
    return docId;
}

/**
 * 取单个块的 DOM
 * @param {string} id
 * @returns {Promise<string|null>}
 */
async function getBlockDom(id) {
    const res = await fetchSyncPost("/api/block/getBlockDOM", { id });
    if (res && res.code === 0 && res.data && typeof res.data.dom === "string") {
        return res.data.dom;
    }
    return null;
}

/**
 * 提交一个事务（多个 update 操作合并为一次调用，编辑器只刷新一次）
 * @param {Array<Object>} doOperations
 * @returns {Promise<void>}
 */
async function commitTransaction(doOperations) {
    if (!doOperations.length) return;
    const res = await fetchSyncPost("/api/transactions", {
        transactions: [{ doOperations, undoOperations: null }],
        reqId: Date.now(), // 必填，且必须是数字
    });
    if (!res || res.code !== 0) {
        throw new Error(`提交事务失败：${(res && res.msg) || "未知错误"}`);
    }
}

/* ============================== 插件主体 ============================== */

class BatchHeadingAdjustPlugin extends Plugin {

    constructor(...args) {
        super(...args);
        /** @type {{mode:string, level:number, offset:number, scope:string}} */
        this.config = { ...DEFAULT_CONFIG };
        /** @type {Dialog|null} 当前打开的面板 */
        this.panel = null;
        /** @type {string} 面板绑定的文档 ID */
        this.panelDocId = "";
        /** @type {Array<{id:string, dom:string}>} 上一次调整前的快照，用于撤销 */
        this.lastSnapshot = null;
        /**
         * 本次面板锁定的选区：打开面板那一刻定下来，之后只切数据源、不再回编辑器读
         * @type {{docId:string, blocks:Array, headings:Array, caret:boolean}}
         */
        this.captured = { docId: "", blocks: [], headings: [], caret: false };
        /** 后台监听到的最近一次有效选区（点顶栏图标会让编辑器失焦，这份是兜底） */
        this.lastLiveSelection = null;
        /** 选区监听的防抖定时器 */
        this.selectionTimer = null;
        /** 选区监听回调（存引用，方便卸载） */
        this.selectionHandler = null;
        /** 当前文档的标题块总数（面板展示用） */
        this.docTotal = null;
        /** 是否正在执行，防重复点击 */
        this.running = false;
    }

    /* ---------------- 生命周期 ---------------- */

    async onload() {
        this.injectStyle();
        this.addIcons(ICON_SVG);

        await this.loadConfig();

        // 顶栏按钮：打开设置面板
        this.addTopBar({
            icon: ICON_ID,
            title: "标题批量调整",
            position: "right",
            callback: () => this.openPanel(),
        });

        // 命令：可在 设置 → 快捷键 里绑定
        this.addCommand({
            langKey: "openPanel",
            langText: "标题批量调整：打开面板",
            hotkey: "",
            callback: () => this.openPanel(),
        });

        // 插件设置页：放一个入口按钮，方便从设置里进入
        this.initSetting();

        // 后台盯着选区：用户选完块、还没点顶栏图标时就把选区记下来，
        // 因为点图标那一刻编辑器就失焦了，等到面板里再读必然读到空。
        this.bindSelectionWatcher();
    }

    onunload() {
        this.unbindSelectionWatcher();
        if (this.panel) {
            this.panel.destroy();
            this.panel = null;
        }
        this.removeStyle();
    }

    /* ---------------- 选区监听（缓存最后一次有效选区） ---------------- */

    /** 挂上选区监听：mouseup / keyup / selectionchange，防抖后记一份快照 */
    bindSelectionWatcher() {
        this.selectionHandler = () => {
            // 不再用 document.activeElement 判断：思源里点一下顶栏图标、面板里的单选，
            // 焦点就走人了，但选区其实还在。空读取本来就不会覆盖旧快照，所以不必防。
            if (this.selectionTimer) clearTimeout(this.selectionTimer);
            this.selectionTimer = setTimeout(() => {
                this.selectionTimer = null;
                const snap = readSelectionSnapshot(this.resolveActiveProtyle());
                if (!snap.blocks.length && !snap.caret) return; // 空读取不覆盖
                this.lastLiveSelection = {
                    blocks: snap.blocks,
                    headings: snap.headings,
                    caret: snap.caret,
                    docId: this.resolveActiveDocId(),
                    ts: Date.now(),
                };
            }, 120);
        };

        document.addEventListener("mouseup", this.selectionHandler, true);
        document.addEventListener("keyup", this.selectionHandler, true);
        document.addEventListener("selectionchange", this.selectionHandler, true);
    }

    unbindSelectionWatcher() {
        if (this.selectionTimer) {
            clearTimeout(this.selectionTimer);
            this.selectionTimer = null;
        }
        if (!this.selectionHandler) return;
        document.removeEventListener("mouseup", this.selectionHandler, true);
        document.removeEventListener("keyup", this.selectionHandler, true);
        document.removeEventListener("selectionchange", this.selectionHandler, true);
        this.selectionHandler = null;
    }

    /**
     * 定下本次面板要用的选区：现场还读得到就用现场，否则用刚才缓存的（同文档、10 分钟内）
     * @param {string} docId 当前文档 ID
     * @param {boolean} liveOnly 只读现场、不用缓存（「重新捕获」用）
     * @returns {{docId:string, blocks:Array, headings:Array, caret:boolean}}
     */
    resolveCapturedSelection(docId, liveOnly = false) {
        const live = readSelectionSnapshot(this.resolveActiveProtyle());
        if (live.blocks.length) {
            return { docId, blocks: live.blocks, headings: live.headings, caret: live.caret };
        }
        if (liveOnly) return { docId, blocks: [], headings: [], caret: false };

        const cached = this.lastLiveSelection;
        if (cached && cached.blocks.length && Date.now() - cached.ts < SELECTION_TTL) {
            if (!cached.docId || !docId || cached.docId === docId) {
                return {
                    docId: cached.docId || docId,
                    blocks: cached.blocks,
                    headings: cached.headings,
                    caret: cached.caret,
                };
            }
        }
        return { docId, blocks: [], headings: [], caret: false };
    }

    /* ---------------- 配置读写 ---------------- */

    async loadConfig() {
        try {
            const saved = await this.loadData(CONFIG_FILE);
            if (saved && typeof saved === "object") {
                this.config = { ...DEFAULT_CONFIG, ...saved };
            }
        } catch (e) {
            console.warn("[batch-heading-adjust] 读取配置失败，使用默认值", e);
        }
        // 兜底纠正非法值
        this.config.level = clampLevel(Number(this.config.level) || DEFAULT_CONFIG.level);
        this.config.offset = Math.min(MAX_OFFSET, Math.max(MIN_OFFSET, Math.trunc(Number(this.config.offset) || 0)));
        if (this.config.mode !== "fixed" && this.config.mode !== "offset") {
            this.config.mode = DEFAULT_CONFIG.mode;
        }
        if (this.config.scope !== SCOPE_SELECTION) {
            this.config.scope = SCOPE_DOC;
        }
    }

    async saveConfig() {
        try {
            await this.saveData(CONFIG_FILE, this.config);
        } catch (e) {
            console.warn("[batch-heading-adjust] 保存配置失败", e);
        }
    }

    /* ---------------- 样式 ---------------- */

    injectStyle() {
        if (document.getElementById(STYLE_ID)) return;
        const style = document.createElement("style");
        style.id = STYLE_ID;
        style.textContent = PANEL_CSS;
        document.head.appendChild(style);
    }

    removeStyle() {
        const el = document.getElementById(STYLE_ID);
        if (el) el.remove();
    }

    /* ---------------- 取当前活动文档 ---------------- */

    /**
     * 解析当前活动文档 ID（只取当前聚焦的那一个文档，不是所有打开的文档）
     * @returns {string}
     */
    resolveActiveDocId() {
        // 首选：思源提供的 getActiveEditor()
        try {
            const protyle = getActiveEditor(true) || getActiveEditor();
            const id = protyle && protyle.background && protyle.background.ial
                ? protyle.background.ial.id
                : "";
            if (id) return id;
        } catch (e) {
            // 忽略，走 DOM 兜底
        }

        // 兜底 1：聚焦元素所在的编辑器
        try {
            const active = document.activeElement;
            const protyleEl = active ? active.closest(".protyle") : null;
            if (protyleEl) {
                const node = protyleEl.querySelector(".protyle-background[data-node-id],.protyle-title[data-node-id]");
                if (node) return node.getAttribute("data-node-id") || "";
            }
        } catch (e) {
            // 忽略
        }

        // 兜底 2：页面上最后一个编辑器
        const bg = document.querySelector(".protyle-background[data-node-id],.protyle-title[data-node-id]");
        return bg ? (bg.getAttribute("data-node-id") || "") : "";
    }

    /* ---------------- 面板 ---------------- */

    /** 捕获区（灰显只读）的 HTML，单独抽出来是为了「重新捕获」时能原地重绘 */
    buildCaptureHtml() {
        const captured = this.captured || { blocks: [], headings: [], caret: false };
        const capBlocks = captured.blocks.length;
        const capHeadings = captured.headings.length;
        const capOthers = Math.max(0, capBlocks - capHeadings);

        // 捕获到的标题：最多列 6 条，其余折叠成一行
        const MAX_ITEMS = 6;
        const items = captured.headings.slice(0, MAX_ITEMS).map((h) => `
      <div class="bha-cap-item"><span class="bha-cap-tag">H${h.level}</span><span class="bha-cap-text">${escapeHtml(h.text || "（空标题）")}</span></div>`).join("");
        const moreTip = captured.headings.length > MAX_ITEMS
            ? `<div class="bha-cap-more">…另有 ${captured.headings.length - MAX_ITEMS} 个标题</div>`
            : "";
        const otherTip = capOthers > 0
            ? `<div class="bha-cap-other">另有 ${capOthers} 个非标题块，选中块模式下会被忽略</div>`
            : "";

        const capHead = capBlocks
            ? `打开面板时捕获：选中块 <b>${capBlocks}</b> 个 · 其中标题 <b>${capHeadings}</b> 个`
            : "打开面板时未捕获到选中块";
        // 空捕获时附一行诊断，方便一眼看出是「选区没了」还是「选区找错编辑区」
        const diag = capBlocks ? "" : `<div class="bha-cap-diag">诊断：${escapeHtml(describeSelectionDiag())}</div>`;

        return `
      <div class="bha-cap-head">${capHead}</div>
      ${items ? `<div class="bha-cap-list">${items}</div>` : ""}
      ${moreTip}
      ${otherTip}
      ${diag}`;
    }

    /** 面板 HTML（按当前配置回显；捕获区按打开面板那一刻的选区渲染） */
    buildPanelHtml() {
        const cfg = this.config;
        const fixedActive = cfg.mode === "fixed";
        const scopeIsSelection = cfg.scope === SCOPE_SELECTION;

        const levelOptions = Array.from({ length: MAX_LEVEL }, (_, i) => {
            const lv = i + 1;
            const sel = lv === cfg.level ? " selected" : "";
            return `<option value="${lv}"${sel}>H${lv}（${lv} 级标题）</option>`;
        }).join("");

        return `
<div class="bha">
  <div class="bha-doc">当前文档：<b class="bha-doc-title">读取中…</b> · 共 <b class="bha-total">-</b> 个标题块</div>

  <div class="bha-block bha-scope">
    <div class="bha-scope-head">
      <span class="bha-scope-title">处理范围</span>
      <button class="b3-button b3-button--text bha-recapture" style="font-size:12px;padding:0 4px;">重新捕获</button>
    </div>
    <div class="bha-scope-radios">
      <label class="bha-mode">
        <input type="radio" name="bha-scope" value="doc" ${scopeIsSelection ? "" : "checked"}>
        整篇文档
      </label>
      <label class="bha-mode">
        <input type="radio" name="bha-scope" value="selection" ${scopeIsSelection ? "checked" : ""}>
        仅选中块
      </label>
    </div>
    <div class="bha-capture" data-capture>${this.buildCaptureHtml()}
    </div>
    <div class="bha-hint bha-sel-hint"></div>
  </div>

  <div class="bha-block ${fixedActive ? "is-active" : ""}" data-block="fixed">
    <label class="bha-mode">
      <input type="radio" name="bha-mode" value="fixed" ${fixedActive ? "checked" : ""}>
      模式一：全部统一设置为指定等级
    </label>
    <div class="bha-row ${fixedActive ? "" : "is-disabled"}" data-row="fixed">
      <select class="b3-select bha-level">${levelOptions}</select>
      <span class="bha-unit">范围内的标题块统一变成该级别</span>
    </div>
  </div>

  <div class="bha-block ${fixedActive ? "" : "is-active"}" data-block="offset">
    <label class="bha-mode">
      <input type="radio" name="bha-mode" value="offset" ${fixedActive ? "" : "checked"}>
      模式二：整体偏移升降级（边界钳位）
    </label>
    <div class="bha-row ${fixedActive ? "is-disabled" : ""}" data-row="offset">
      <input class="b3-text-field bha-offset" type="number" step="1" min="${MIN_OFFSET}" max="${MAX_OFFSET}" value="${cfg.offset}">
      <span class="bha-unit">步：正数降级（H2→H3），负数升级（H2→H1），最小 H1 / 最大 H6</span>
    </div>
  </div>

  <div class="bha-hint">
    只处理「块类型为标题」的块，只读取每个标题自身的级别，
    不看父子嵌套关系、不做大纲树对齐。执行前会弹出预览统计确认。
  </div>

  <div class="bha-actions">
    <button class="b3-button b3-button--outline bha-undo" disabled>撤销上次调整</button>
    <button class="b3-button b3-button--text bha-refresh">刷新统计</button>
    <span class="bha-grow"></span>
    <button class="b3-button bha-run">执行</button>
  </div>
</div>`;
    }

    /** 打开面板 */
    openPanel() {
        const docId = this.resolveActiveDocId();
        if (!docId) {
            showMessage("请先在编辑器中打开一篇文档", 4000, "info");
            return;
        }

        // 关键：一打开面板焦点就跑了，所以「本次面板处理哪些块」
        // 在这里一次定死（现场读得到用现场，读不到用后台缓存的那份）。
        this.captured = this.resolveCapturedSelection(docId);

        // 同一时间只保留一个面板
        if (this.panel) {
            this.panel.destroy();
            this.panel = null;
        }

        const dialog = new Dialog({
            title: "标题批量调整",
            content: `<div class="b3-dialog__content">${this.buildPanelHtml()}</div>`,
            width: "560px",
        });
        this.panel = dialog;
        this.panelDocId = docId;

        const root = dialog.element.querySelector(".bha");
        if (!root) return;
        this.bindPanel(root);
        this.syncScopeUi(root);
        this.refreshStats(root);
    }

    /** 取当前活动的 protyle 实例（拿不到就返回 null，交给 DOM 兜底） */
    resolveActiveProtyle() {
        try {
            const protyle = getActiveEditor(true) || getActiveEditor();
            if (protyle && protyle.wysiwyg) return protyle;
        } catch (e) {
            // 忽略
        }
        return null;
    }

    /** 绑定面板交互 */
    bindPanel(root) {
        const levelSelect = root.querySelector(".bha-level");
        const offsetInput = root.querySelector(".bha-offset");
        const runBtn = root.querySelector(".bha-run");
        const undoBtn = root.querySelector(".bha-undo");
        const refreshBtn = root.querySelector(".bha-refresh");

        // 撤销按钮状态：有快照才可点
        undoBtn.disabled = !(this.lastSnapshot && this.lastSnapshot.length);

        // 处理范围：只切数据源，不再回编辑器读选区
        root.querySelectorAll('input[name="bha-scope"]').forEach((radio) => {
            radio.addEventListener("change", () => {
                if (!radio.checked) return;
                this.config.scope = radio.value === SCOPE_SELECTION ? SCOPE_SELECTION : SCOPE_DOC;
                this.syncScopeUi(root);
                this.saveConfig();
            });
        });

        // 模式互斥：切换时另一组输入禁用
        root.querySelectorAll('input[name="bha-mode"]').forEach((radio) => {
            radio.addEventListener("change", () => {
                if (!radio.checked) return;
                this.config.mode = radio.value;
                this.syncModeUi(root);
                this.saveConfig();
            });
        });

        levelSelect.addEventListener("change", () => {
            this.config.level = clampLevel(Number(levelSelect.value));
            this.saveConfig();
        });

        offsetInput.addEventListener("change", () => {
            let v = Math.trunc(Number(offsetInput.value) || 0);
            v = Math.min(MAX_OFFSET, Math.max(MIN_OFFSET, v));
            offsetInput.value = String(v);
            this.config.offset = v;
            this.saveConfig();
        });

        refreshBtn.addEventListener("click", () => {
            // 只刷新文档层面的统计（标题名 / 总数）；捕获到的选区是打开面板时定下的，不跟着变
            const docId = this.resolveActiveDocId();
            if (docId) this.panelDocId = docId;
            this.lastSnapshot = null;
            undoBtn.disabled = true;
            this.refreshStats(root);
        });

        runBtn.addEventListener("click", () => this.runAdjust(root));

        // 重新捕获：现场再读一次选区（面板打开后蓝色高亮通常还在），读到就刷新灰显列表
        const recaptureBtn = root.querySelector(".bha-recapture");
        if (recaptureBtn) {
            recaptureBtn.addEventListener("click", () => {
                this.captured = this.resolveCapturedSelection(this.panelDocId, true);
                this.renderCapture(root);
                this.syncScopeUi(root);
                if (!this.captured.headings.length) {
                    showMessage("还是没读到选区：确认编辑器里还有蓝色高亮，再点一次「重新捕获」", 6000, "info");
                } else {
                    showMessage(`已捕获 ${this.captured.headings.length} 个标题块`, 3000, "info");
                    if (this.config.scope === SCOPE_DOC) {
                        // 刚捕获到，顺手把范围切到「仅选中块」，符合用户此刻的意图
                        this.config.scope = SCOPE_SELECTION;
                        this.saveConfig();
                        const radio = root.querySelector('input[name="bha-scope"][value="selection"]');
                        if (radio) radio.checked = true;
                        this.syncScopeUi(root);
                    }
                }
            });
        }

        undoBtn.addEventListener("click", () => this.undoLast(root));
    }

    /** 只重绘捕获区（灰显列表） */
    renderCapture(root) {
        if (!root || !root.isConnected) return;
        const box = root.querySelector("[data-capture]");
        if (!box) return;
        box.innerHTML = this.buildCaptureHtml();
    }

    /** 根据当前模式，切换两组的启用状态 */
    syncModeUi(root) {
        if (!root || typeof root.querySelectorAll !== "function") return;
        const isFixed = this.config.mode === "fixed";
        root.querySelectorAll("[data-block]").forEach((block) => {
            block.classList.toggle("is-active", block.dataset.block === this.config.mode);
        });
        const fixedRow = root.querySelector('[data-row="fixed"]');
        const offsetRow = root.querySelector('[data-row="offset"]');
        if (fixedRow) fixedRow.classList.toggle("is-disabled", !isFixed);
        if (offsetRow) offsetRow.classList.toggle("is-disabled", isFixed);

        // 禁用态下直接 disable 控件，避免误操作
        const levelSelect = root.querySelector(".bha-level");
        const offsetInput = root.querySelector(".bha-offset");
        if (levelSelect) levelSelect.disabled = !isFixed;
        if (offsetInput) offsetInput.disabled = isFixed;
    }

    /** 根据处理范围，刷新提示文案（捕获列表是只读的，不在这里改） */
    syncScopeUi(root) {
        if (!root || !root.isConnected) return;
        const isSelection = this.config.scope === SCOPE_SELECTION;
        const hintEl = root.querySelector(".bha-sel-hint");
        if (!hintEl) return;

        const captured = this.captured || { blocks: [], headings: [], caret: false };
        const n = captured.headings.length;

        if (!isSelection) {
            hintEl.textContent = n
                ? "处理当前活动文档内的全部标题块。要只改上面捕获的那几个，就把范围切到「仅选中块」。"
                : "处理当前活动文档内的全部标题块。";
            return;
        }
        if (!n) {
            hintEl.textContent = "没捕获到选区：回编辑器选中块（蓝色高亮要还在），再点上面的「重新捕获」；或者重新打开面板。";
        } else if (captured.caret) {
            hintEl.textContent = "捕获到的是光标所在的标题（没有真正选中内容），只处理上面这一个。";
        } else {
            hintEl.textContent = `只处理上面列出的这 ${n} 个标题块；要换选区就在编辑器里重选，再点「重新捕获」。`;
        }
    }

    /** 刷新面板上的文档标题与标题数量 */
    async refreshStats(root) {
        if (!root || !root.isConnected || typeof root.querySelector !== "function") return;
        const titleEl = root.querySelector(".bha-doc-title");
        const totalEl = root.querySelector(".bha-total");
        if (totalEl) totalEl.textContent = "-";
        if (titleEl) titleEl.textContent = "读取中…";

        try {
            const [title, headings] = await Promise.all([
                queryDocTitle(this.panelDocId),
                queryHeadingBlocks(this.panelDocId),
            ]);
            if (!root.isConnected) return;
            this.docTotal = headings.length;
            if (titleEl) titleEl.textContent = title;
            if (totalEl) totalEl.textContent = String(headings.length);
        } catch (e) {
            if (!root.isConnected) return;
            this.docTotal = null;
            if (titleEl) titleEl.textContent = this.panelDocId;
            if (totalEl) totalEl.textContent = "?";
            showMessage(String(e.message || e), 6000, "error");
        }
        this.syncModeUi(root);
        this.syncScopeUi(root);
    }

    /* ---------------- 执行调整 ---------------- */

    /**
     * 主流程：算方案 → 弹预览统计确认 → 落库
     * @param {HTMLElement} root 面板根节点
     */
    async runAdjust(root) {
        if (this.running) return;
        this.running = true;
        const runBtn = root.querySelector(".bha-run");
        if (runBtn) {
            runBtn.disabled = true;
            runBtn.textContent = "计算中…";
        }

        try {
            const docId = this.panelDocId;
            if (!docId) {
                showMessage("没有找到当前文档，请重新打开面板", 4000, "error");
                return;
            }

            // ===== 唯一的差异点：标题块从哪来 =====
            const isSelection = this.config.scope === SCOPE_SELECTION;
            let headings;
            if (isSelection) {
                // 只认打开面板那一刻捕获的那批，不再回编辑器读
                headings = (this.captured && this.captured.headings) || [];
                if (!headings.length) {
                    showMessage("没捕获到标题块：回编辑器选中块后点「重新捕获」，或关掉面板重选再打开", 6000, "info");
                    return;
                }
                // 面板挂着的文档和捕获选区所在文档不一致时，宁可停下也不乱改
                if (this.captured.docId && this.captured.docId !== docId) {
                    showMessage("捕获的选区和当前文档不是同一篇，请关掉面板后重新打开", 6000, "error");
                    return;
                }
            } else {
                headings = await queryHeadingBlocks(docId);
                if (!headings.length) {
                    showMessage("当前文档没有标题块，无需调整", 4000, "info");
                    return;
                }
            }

            const plan = computePlan(headings, this.config);
            if (!plan.changed.length) {
                const tip = plan.clampedUnchanged > 0
                    ? `范围内的标题都已在目标状态（其中 ${plan.clampedUnchanged} 个已触达 H1/H6 边界）`
                    : "范围内的标题都已在目标状态，无需调整";
                showMessage(tip, 5000, "info");
                return;
            }

            // 执行前确认弹窗（带预览统计 + 当前文档名 + 处理范围）
            const docTitle = await queryDocTitle(docId);
            this.showPreviewDialog(plan, docTitle, {
                isSelection,
                docTotal: this.docTotal,
                collapsed: !!(this.captured && this.captured.caret),
            }, async () => {
                const count = await this.applyPlan(plan);
                const undoBtn = root.querySelector(".bha-undo");
                if (undoBtn) undoBtn.disabled = !(this.lastSnapshot && this.lastSnapshot.length);
                showMessage(`已调整 ${count} 个标题块`, 4000, "info");
                this.refreshStats(root);
            });
        } catch (e) {
            console.error("[batch-heading-adjust]", e);
            showMessage(String(e.message || e), 6000, "error");
        } finally {
            this.running = false;
            if (runBtn && runBtn.isConnected) {
                runBtn.disabled = false;
                runBtn.textContent = "执行";
            }
        }
    }

    /**
     * 预览统计确认弹窗
     * @param {Object} plan 计算出的调整方案
     * @param {string} docTitle 当前文档名（显示在弹窗里）
     * @param {{isSelection:boolean, docTotal:number|null, collapsed:boolean}} scopeInfo 处理范围信息
     * @param {Function} onConfirm 确认后的回调
     */
    showPreviewDialog(plan, docTitle, scopeInfo, onConfirm) {
        const modeText = this.config.mode === "fixed"
            ? `统一设置为 H${clampLevel(this.config.level)}`
            : `整体偏移 ${this.config.offset > 0 ? "+" : ""}${this.config.offset} 级（边界钳位）`;
        const isSelection = !!(scopeInfo && scopeInfo.isSelection);
        const docTotal = scopeInfo && scopeInfo.docTotal != null ? scopeInfo.docTotal : this.docTotal;
        const scopeText = isSelection
            ? `仅选中块${scopeInfo && scopeInfo.collapsed ? "（光标所在标题）" : ""}`
            : "整篇文档";
        const totalLabel = isSelection
            ? `选中的标题块${docTotal != null ? `（文档共 ${docTotal} 个）` : ""}`
            : "文档内标题块总数";

        const content = `
<div class="b3-dialog__content">
  <div class="bha-stat">
    <div class="bha-stat-row"><span>当前文档</span><span class="bha-doc-title">${escapeHtml(docTitle)}</span></div>
    <div class="bha-stat-row"><span>处理范围</span><span class="bha-stat-num">${escapeHtml(scopeText)}</span></div>
    <div class="bha-stat-row"><span>调整方式</span><span class="bha-stat-num">${modeText}</span></div>
    <div class="bha-stat-row"><span>${escapeHtml(totalLabel)}</span><span class="bha-stat-num">${plan.total}</span></div>
    <div class="bha-stat-row"><span>将要变更</span><span class="bha-stat-num">${plan.changed.length}</span></div>
    <div class="bha-stat-row"><span>不受影响（已在目标级别）</span><span class="bha-stat-num">${plan.unchanged}</span></div>
    <div class="bha-stat-row"><span>触达边界（H1/H6）被钳位</span><span class="bha-stat-num">${plan.clamped}</span></div>
  </div>
  ${plan.clampedUnchanged > 0
                ? `<div class="bha-warn" style="margin-top:10px;">其中 ${plan.clampedUnchanged} 个标题已顶到 H1/H6 边界，本次不会变动。</div>`
                : ""}
  <div class="bha-hint" style="margin-top:10px;">确认后将一次性提交，可在面板中点「撤销上次调整」回滚。</div>
</div>
<div class="b3-dialog__action">
  <button class="b3-button b3-button--cancel">取消</button>
  <div class="fn__space"></div>
  <button class="b3-button b3-button--text">确认调整</button>
</div>`;

        const dialog = new Dialog({
            title: "确认调整",
            content,
            width: "440px",
        });

        const cancelBtn = dialog.element.querySelector(".b3-button--cancel");
        const okBtn = dialog.element.querySelector(".b3-button--text");
        cancelBtn.addEventListener("click", () => dialog.destroy());
        okBtn.addEventListener("click", async () => {
            okBtn.disabled = true;
            okBtn.textContent = "执行中…";
            dialog.destroy();
            try {
                await onConfirm();
            } catch (e) {
                console.error("[batch-heading-adjust]", e);
                showMessage(String(e.message || e), 6000, "error");
            }
        });
    }

    /**
     * 真正落库：逐块取 DOM → 改写级别 → 合并成一个事务提交
     * @param {{changed:Array<{id:string,from:number,to:number}>}} plan
     * @returns {Promise<number>} 实际变更数量
     */
    async applyPlan(plan) {
        const ops = [];
        const snapshot = [];

        // 分批并发取 DOM，避免大文档串行请求过慢
        const chunkSize = 10;
        for (let i = 0; i < plan.changed.length; i += chunkSize) {
            const chunk = plan.changed.slice(i, i + chunkSize);
            const doms = await Promise.all(chunk.map((item) => getBlockDom(item.id)));
            chunk.forEach((item, idx) => {
                const oldDom = doms[idx];
                if (!oldDom) return;
                const newDom = rewriteHeadingDom(oldDom, item.to);
                if (!newDom) return;
                snapshot.push({ id: item.id, dom: oldDom });
                ops.push({
                    action: "update",
                    id: item.id,
                    data: newDom,
                    parentID: "",
                    previousID: "",
                });
            });
        }

        if (!ops.length) {
            throw new Error("没有取到可修改的标题块 DOM，操作已取消");
        }

        await commitTransaction(ops);

        // 快照用于「撤销上次调整」
        this.lastSnapshot = snapshot;
        return ops.length;
    }

    /** 撤销上一次调整：把快照里的旧 DOM 再写回去 */
    async undoLast(root) {
        const snapshot = this.lastSnapshot;
        if (!snapshot || !snapshot.length) {
            showMessage("没有可撤销的调整记录", 4000, "info");
            return;
        }
        const undoBtn = root.querySelector(".bha-undo");
        if (undoBtn) undoBtn.disabled = true;

        try {
            const ops = snapshot.map((item) => ({
                action: "update",
                id: item.id,
                data: item.dom,
                parentID: "",
                previousID: "",
            }));
            await commitTransaction(ops);
            this.lastSnapshot = null;
            showMessage(`已撤销 ${ops.length} 个标题的调整`, 4000, "info");
            this.refreshStats(root);
        } catch (e) {
            console.error("[batch-heading-adjust]", e);
            showMessage(String(e.message || e), 6000, "error");
            if (undoBtn) undoBtn.disabled = false;
        }
    }

    /* ---------------- 插件设置页 ---------------- */

    initSetting() {
        this.setting = new Setting({
            confirmCallback: () => {
                this.saveConfig();
            },
        });

        const btn = document.createElement("button");
        btn.className = "b3-button b3-button--outline";
        btn.textContent = "打开调整面板";
        btn.addEventListener("click", () => this.openPanel());

        this.setting.addItem({
            title: "标题批量调整",
            description: "对标题块做批量统一等级或整体偏移调整。处理范围可选「整篇文档」或「仅选中块」（先在编辑器里选中标题）。也可以点右上角顶栏图标进入。",
            actionElement: btn,
        });

        const tip = document.createElement("div");
        tip.style.cssText = "font-size:12px;line-height:1.7;color:var(--b3-theme-on-surface-variant);";
        tip.innerHTML = "当前记忆的参数：范围 " + (this.config.scope === SCOPE_SELECTION ? "仅选中块" : "整篇文档")
            + "，模式 " + (this.config.mode === "fixed" ? "统一等级" : "偏移升降")
            + "，目标 " + (this.config.mode === "fixed" ? "H" + this.config.level : (this.config.offset > 0 ? "+" : "") + this.config.offset + " 级")
            + "。参数在面板里修改后会自动保存。";
        this.setting.addItem({
            title: "提示",
            description: "",
            actionElement: tip,
        });
    }
}

/* 兼容思源加载器：默认导出插件类 */
module.exports = BatchHeadingAdjustPlugin;
module.exports.default = BatchHeadingAdjustPlugin;
/* 纯函数导出，便于单元测试与调试（不影响插件运行） */
module.exports._internal = {
    computePlan,
    rewriteHeadingDom,
    parseSubtype,
    clampLevel,
    escapeHtml,
    readSelectionSnapshot,
    getWindowRange,
    editorElOfNode,
    getUsableRange,
    pickEditorWithBlockSelect,
    pickHeadings,
    dedupeBlocks,
    describeSelectionDiag,
    describeBlock,
    collectBlockSelectedEls,
    innermostBlocksInRange,
};
