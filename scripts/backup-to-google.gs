/**
 * 二游消费记录 → Google Drive 自动备份（Google Apps Script）
 *
 * 每天把 Supabase 里的 purchases / games / products / settings 四张表备份到 Google Drive：
 *   - 「二游消费记录 备份（最新）」Google 表格：每张表一个分页，每次覆盖成最新数据，方便直接查看
 *   - snapshot_YYYY-MM-DD_HHmm.json：每次一份完整快照，保留最近 KEEP_SNAPSHOTS 份（旧的移到回收站）
 * 两者都放在 Drive 的「二游消费记录 备份」文件夹里。每天跑一次也顺便给 Supabase 保活。
 *
 * ── 安装步骤 ──────────────────────────────────────────────
 * 1. 打开 https://script.google.com → 新项目，把默认代码全部删掉，粘贴本文件全部内容，Ctrl+S 保存。
 * 2. 左侧齿轮「项目设置」：
 *    - 时区改成 (GMT+08:00) Kuala Lumpur（决定备份几点跑、快照文件名里的时间）
 *    - 拉到最下面「脚本属性」→ 添加两条：
 *        SUPABASE_URL          Supabase 控制台 → Project Settings → API 里的 Project URL
 *                              （就是 .env 里 VITE_SUPABASE_URL 那个值）
 *        SUPABASE_SERVICE_KEY  Supabase 控制台 → Project Settings → API Keys 里的
 *                              service_role key（或新版的 secret key）
 *    ⚠ service key 能绕过 RLS 读写全部数据，只放在这里，不要写进代码、不要放进 GitHub。
 * 3. 回到编辑器，顶部函数下拉选 setupDailyBackup → 运行。
 *    第一次会要求授权：选你的 Google 账号 →「高级」→「前往…（不安全）」→ 允许。
 *    （提示“不安全”是因为这是你自己写的脚本、没经过 Google 审核，正常现象。）
 * 4. 跑完去 Google Drive 看「二游消费记录 备份」文件夹。之后每天凌晨 4 点左右自动备份。
 *    备份失败时 Google 会发邮件通知你。
 * ─────────────────────────────────────────────────────────
 */

const TABLES = [
  // order 要能唯一确定顺序（末尾带 id），分页时才不会重复/漏行
  { name: 'purchases', order: 'order_date.desc,created_at.desc,id.asc' },
  { name: 'games', order: 'name.asc,id.asc' },
  { name: 'products', order: 'created_at.asc,id.asc' },
  { name: 'settings', order: 'user_id.asc' },
];
const FOLDER_NAME = '二游消费记录 备份';
const SPREADSHEET_NAME = '二游消费记录 备份（最新）';
const INFO_SHEET = '备份信息';
const KEEP_SNAPSHOTS = 30;
const PAGE_SIZE = 1000; // Supabase 默认单次最多返回 1000 行

/** 运行一次：设置每天自动备份，并立刻备份一次。重复运行不会产生重复的定时任务。 */
function setupDailyBackup() {
  ScriptApp.getProjectTriggers()
    .filter((t) => t.getHandlerFunction() === 'backup')
    .forEach((t) => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('backup').timeBased().everyDays(1).atHour(4).create();
  backup();
}

/** 备份主流程（定时任务调用的就是它，也可以手动运行）。 */
function backup() {
  const props = PropertiesService.getScriptProperties();
  const url = (props.getProperty('SUPABASE_URL') || '').trim().replace(/\/+$/, '');
  const key = (props.getProperty('SUPABASE_SERVICE_KEY') || '').trim();
  if (!url || !key) {
    throw new Error('请先在「项目设置 → 脚本属性」里填写 SUPABASE_URL 和 SUPABASE_SERVICE_KEY');
  }

  // 先把所有表都读成功再写入；任何一张失败就抛错，不会留下写了一半的备份
  const data = {};
  TABLES.forEach((t) => {
    data[t.name] = fetchTable_(url, key, t);
  });

  const folder = getFolder_(props);
  writeSnapshot_(folder, data);
  writeSpreadsheet_(props, folder, data);
  pruneSnapshots_(folder);

  console.log(TABLES.map((t) => `${t.name}: ${data[t.name].length} 行`).join('，'));
}

function fetchTable_(url, key, table) {
  const headers = { apikey: key };
  // 旧版 service_role key 是 JWT（eyJ 开头），需要同时放进 Authorization；
  // 新版 sb_secret_ key 不是 JWT，只能放在 apikey 头里
  if (key.indexOf('eyJ') === 0) headers.Authorization = 'Bearer ' + key;

  const rows = [];
  for (let offset = 0; ; offset += PAGE_SIZE) {
    const res = UrlFetchApp.fetch(
      `${url}/rest/v1/${table.name}?select=*&order=${table.order}&limit=${PAGE_SIZE}&offset=${offset}`,
      { headers, muteHttpExceptions: true },
    );
    const code = res.getResponseCode();
    if (code !== 200) {
      throw new Error(
        `读取 ${table.name} 失败：HTTP ${code}（Supabase 项目可能被暂停了，或 key 填错了）` +
          res.getContentText().slice(0, 300),
      );
    }
    const page = JSON.parse(res.getContentText());
    rows.push(...page);
    if (page.length < PAGE_SIZE) return rows;
  }
}

function getFolder_(props) {
  const id = props.getProperty('FOLDER_ID');
  if (id) {
    try {
      const folder = DriveApp.getFolderById(id);
      if (!folder.isTrashed()) return folder;
    } catch (e) {
      // 文件夹被删掉了，下面重新建
    }
  }
  const folder = DriveApp.createFolder(FOLDER_NAME);
  props.setProperty('FOLDER_ID', folder.getId());
  return folder;
}

function writeSnapshot_(folder, data) {
  const stamp = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd_HHmm');
  const json = JSON.stringify({ exported_at: new Date().toISOString(), tables: data }, null, 1);
  folder.createFile(`snapshot_${stamp}.json`, json, 'application/json');
}

/** 只保留最近 KEEP_SNAPSHOTS 份快照；更旧的移到回收站（30 天内还能找回）。 */
function pruneSnapshots_(folder) {
  const files = [];
  const it = folder.getFiles();
  while (it.hasNext()) {
    const f = it.next();
    if (/^snapshot_.*\.json$/.test(f.getName())) files.push(f);
  }
  files
    .sort((a, b) => (a.getName() < b.getName() ? 1 : -1)) // 文件名带时间，新的排前面
    .slice(KEEP_SNAPSHOTS)
    .forEach((f) => f.setTrashed(true));
}

function writeSpreadsheet_(props, folder, data) {
  let ss = null;
  const id = props.getProperty('SPREADSHEET_ID');
  if (id) {
    try {
      if (!DriveApp.getFileById(id).isTrashed()) ss = SpreadsheetApp.openById(id);
    } catch (e) {
      // 表格被删掉了，下面重新建
    }
  }
  if (!ss) {
    ss = SpreadsheetApp.create(SPREADSHEET_NAME);
    ss.getSheets()[0].setName(INFO_SHEET); // 新表格自带的空白分页拿来当「备份信息」
    DriveApp.getFileById(ss.getId()).moveTo(folder);
    props.setProperty('SPREADSHEET_ID', ss.getId());
  }

  // 只覆盖这几个分页；你自己在表格里加的其他分页不会被动到
  writeSheet_(ss, INFO_SHEET, [
    ['备份时间', Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd HH:mm:ss')],
    ...TABLES.map((t) => [`${t.name} 行数`, data[t.name].length]),
  ]);
  TABLES.forEach((t) => writeSheet_(ss, t.name, toGrid_(data[t.name])));
}

function toGrid_(rows) {
  if (!rows.length) return [['（没有数据）']];
  const cols = [];
  rows.forEach((r) => Object.keys(r).forEach((k) => cols.includes(k) || cols.push(k)));
  const body = rows.map((r) =>
    cols.map((c) => {
      const v = r[c];
      if (v == null) return '';
      return typeof v === 'object' ? JSON.stringify(v) : v;
    }),
  );
  return [cols, ...body];
}

function writeSheet_(ss, name, grid) {
  const sheet = ss.getSheetByName(name) || ss.insertSheet(name);
  sheet.clear(); // 连格式一起清掉，上次设的纯文本格式不会残留到别的列
  const width = Math.max(...grid.map((r) => r.length));
  const rows = grid.map((r) => r.concat(Array(width - r.length).fill('')));

  // 含文字的列设成纯文本格式，避免 Sheets 把 "3/4" 之类的备注自动转成日期；
  // 金额等纯数字列保持数字格式，方便直接求和
  for (let c = 0; c < width; c++) {
    if (rows.some((r, i) => i > 0 && typeof r[c] === 'string' && r[c] !== '')) {
      sheet.getRange(1, c + 1, rows.length, 1).setNumberFormat('@');
    }
  }
  sheet.getRange(1, 1, rows.length, width).setValues(rows);
  sheet.setFrozenRows(1);
}
