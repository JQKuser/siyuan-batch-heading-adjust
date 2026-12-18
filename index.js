/*!
 * 标题批量调整 (siyuan-batch-heading-adjust)
 * ---------------------------------------------------------------
 * 思源笔记插件：对「当前活动文档」内的所有标题块做批量级别调整。
 *
 * 模式一 fixed  ：把整篇文档所有标题块统一设置为指定等级 H1~H6
 * 模式二 offset ：把整篇文档所有标题块按偏移步数整体升降级，边界钳位（<H1 保持 H1，>H6 保持 H6）
 *
 * 设计约束（与需求一致）：
 *   1. 只读取每个标题块自身的级别（subtype = h1~h6），不看块的父子嵌套关系，不做树形大纲对齐
 *   2. 只处理块类型为「标题」的块，普通段落不会因为写了 # 号而被处理
 *   3. 批量修改合并进同一个事务（一次 /api/transactions 调用），并保存内存快照支持「撤销上次调整」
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
};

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
        /** @type {{mode:string, level:number, offset:number}} */
        this.config = { ...DEFAULT_CONFIG };
        /** @type {Dialog|null} 当前打开的面板 */
        this.panel = null;
        /** @type {string} 面板绑定的文档 ID */
        this.panelDocId = "";
        /** @type {Array<{id:string, dom:string}>} 上一次调整前的快照，用于撤销 */
        this.lastSnapshot = null;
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
    }

    onunload() {
        if (this.panel) {
            this.panel.destroy();
            this.panel = null;
        }
        this.removeStyle();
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

    /** 面板 HTML（按当前配置回显） */
    buildPanelHtml() {
        const cfg = this.config;
        const fixedActive = cfg.mode === "fixed";
        const levelOptions = Array.from({ length: MAX_LEVEL }, (_, i) => {
            const lv = i + 1;
            const sel = lv === cfg.level ? " selected" : "";
            return `<option value="${lv}"${sel}>H${lv}（${lv} 级标题）</option>`;
        }).join("");

        return `
<div class="bha">
  <div class="bha-doc">当前文档：<b class="bha-doc-title">读取中…</b> · 共 <b class="bha-total">-</b> 个标题块</div>

  <div class="bha-block ${fixedActive ? "is-active" : ""}" data-block="fixed">
    <label class="bha-mode">
      <input type="radio" name="bha-mode" value="fixed" ${fixedActive ? "checked" : ""}>
      模式一：全部统一设置为指定等级
    </label>
    <div class="bha-row ${fixedActive ? "" : "is-disabled"}" data-row="fixed">
      <select class="b3-select bha-level">${levelOptions}</select>
      <span class="bha-unit">所有标题块统一变成该级别</span>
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
    只处理当前文档中「块类型为标题」的块，只读取每个标题自身的级别，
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
        this.refreshStats(root);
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
            // 重新绑定当前活动文档，并刷新统计
            const docId = this.resolveActiveDocId();
            if (docId) this.panelDocId = docId;
            this.lastSnapshot = null;
            undoBtn.disabled = true;
            this.refreshStats(root);
        });

        runBtn.addEventListener("click", () => this.runAdjust(root));

        undoBtn.addEventListener("click", () => this.undoLast(root));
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
            if (titleEl) titleEl.textContent = title;
            if (totalEl) totalEl.textContent = String(headings.length);
        } catch (e) {
            if (!root.isConnected) return;
            if (titleEl) titleEl.textContent = this.panelDocId;
            if (totalEl) totalEl.textContent = "?";
            showMessage(String(e.message || e), 6000, "error");
        }
        this.syncModeUi(root);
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

            const headings = await queryHeadingBlocks(docId);
            if (!headings.length) {
                showMessage("当前文档没有标题块，无需调整", 4000, "info");
                return;
            }

            const plan = computePlan(headings, this.config);
            if (!plan.changed.length) {
                const tip = plan.clampedUnchanged > 0
                    ? `所有标题都已在目标状态（其中 ${plan.clampedUnchanged} 个已触达 H1/H6 边界）`
                    : "所有标题都已在目标状态，无需调整";
                showMessage(tip, 5000, "info");
                return;
            }

            // 执行前确认弹窗（带预览统计 + 当前文档名）
            const docTitle = await queryDocTitle(docId);
            this.showPreviewDialog(plan, docTitle, async () => {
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
     * @param {Function} onConfirm 确认后的回调
     */
    showPreviewDialog(plan, docTitle, onConfirm) {
        const modeText = this.config.mode === "fixed"
            ? `统一设置为 H${clampLevel(this.config.level)}`
            : `整体偏移 ${this.config.offset > 0 ? "+" : ""}${this.config.offset} 级（边界钳位）`;

        const content = `
<div class="b3-dialog__content">
  <div class="bha-stat">
    <div class="bha-stat-row"><span>当前文档</span><span class="bha-doc-title">${escapeHtml(docTitle)}</span></div>
    <div class="bha-stat-row"><span>调整方式</span><span class="bha-stat-num">${modeText}</span></div>
    <div class="bha-stat-row"><span>文档内标题块总数</span><span class="bha-stat-num">${plan.total}</span></div>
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
            description: "对当前活动文档内的所有标题块做批量统一等级或整体偏移调整。也可以点右上角顶栏图标进入。",
            actionElement: btn,
        });

        const tip = document.createElement("div");
        tip.style.cssText = "font-size:12px;line-height:1.7;color:var(--b3-theme-on-surface-variant);";
        tip.innerHTML = "当前记忆的参数：模式 " + (this.config.mode === "fixed" ? "统一等级" : "偏移升降")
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
module.exports._internal = { computePlan, rewriteHeadingDom, parseSubtype, clampLevel, escapeHtml };
