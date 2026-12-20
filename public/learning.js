/* LMS (course enrollments): upload the "course-enrollments" Excel exported from the LMS and see who has finished, who is
   behind and who is overdue. The file is read in this browser only: nothing is uploaded to the server or saved.
   Shown only when the server turns the feature on (LMS_UPLOAD=1). Loaded after app.js, report.js and charts.js. */
"use strict";

let LX = null;   // the file read in this browser session: { file, at, rows, warnings }

// header names in the LMS export (matched loosely, so a renamed or extra column does not break the upload)
const LX_COLS = {
  user: ["user", "name", "learner", "employee", "full name"], email: ["email", "e-mail", "mail"], dept: ["department", "dept"],
  status: ["status"], priority: ["priority"], progress: ["progress %", "progress", "completion %", "completion"],
  done: ["lessons completed", "completed lessons"], total: ["total lessons", "lessons"], due: ["due date", "due", "deadline"], course: ["course", "course name", "course title"],
};
const LX_STATUS = [["Completed", "#1baf7a"], ["In Progress", "#eda100"], ["Not Started", "#eb6834"]];
const lxColor = (s) => (LX_STATUS.find(([k]) => k === s) || [, "#2a78d6"])[1];
const lxToday = () => { const d = new Date(); d.setHours(0, 0, 0, 0); return d; };

async function lxRead(file) {
  await loadExcelJs();
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(await file.arrayBuffer());
  const ws = wb.worksheets.find((w) => w.actualRowCount > 1) || wb.worksheets[0];
  if (!ws) throw new Error("This file has no sheets.");
  const cell = (c) => { const v = c?.value; if (v == null) return null; if (v instanceof Date) return v; if (typeof v === "object") return v.result ?? v.text ?? (v.richText ? v.richText.map((t) => t.text).join("") : null); return v; };
  // find the header row (first row that has a "user" or "email" column) within the first 10 rows
  let headRow = 0, map = {};
  for (let r = 1; r <= Math.min(10, ws.rowCount); r++) {
    const heads = []; ws.getRow(r).eachCell({ includeEmpty: true }, (c, i) => (heads[i] = String(cell(c) ?? "").trim().toLowerCase()));
    const m = {};
    for (const [key, names] of Object.entries(LX_COLS)) { const i = heads.findIndex((x) => x && names.includes(x)); if (i > 0) m[key] = i; }
    if (m.user || m.email) { headRow = r; map = m; break; }
  }
  if (!headRow) throw new Error("This doesn't look like the LMS course-enrollments export: no “User” or “Email” column was found.");
  const warnings = ["status", "progress"].filter((k) => !map[k]).map((k) => `No “${k === "status" ? "Status" : "Progress %"}” column found.`);
  const rows = [], today = lxToday();
  for (let r = headRow + 1; r <= ws.rowCount; r++) {
    const row = ws.getRow(r), g = (k) => (map[k] ? cell(row.getCell(map[k])) : null);
    const user = String(g("user") ?? "").trim(), email = String(g("email") ?? "").trim();
    if (!user && !email) continue;
    let progress = g("progress"); progress = progress == null || progress === "" ? null : Number(String(progress).replace("%", ""));
    const done = Number(g("done")) || 0, total = Number(g("total")) || 0;
    let status = String(g("status") ?? "").trim();
    if (!status) status = progress >= 100 ? "Completed" : progress > 0 ? "In Progress" : "Not Started";
    status = status.replace(/\b\w/g, (c) => c.toUpperCase()).replace(/\s+/g, " ");
    let due = g("due"); if (due && !(due instanceof Date)) { const d = new Date(due); due = isNaN(d) ? null : d; }
    const dept = String(g("dept") ?? "").trim().replace(/\s+/g, " ");
    const completed = status === "Completed" || progress >= 100;
    rows.push({ user: user || email, email, dept: dept ? dept.replace(/\b\w/g, (c) => c.toUpperCase()) : "Not set", status, priority: String(g("priority") ?? "").trim() || "—",
      progress: Number.isFinite(progress) ? Math.max(0, Math.min(100, progress)) : (completed ? 100 : 0), done, total, due, course: String(g("course") ?? "").trim(),
      completed, overdue: !completed && due && due < today, domain: email.includes("@") ? email.split("@")[1].toLowerCase() : "" });
  }
  if (!rows.length) throw new Error("No learners were found under the header row.");
  return { file: file.name, at: new Date(), rows, warnings, sheet: ws.name };
}

async function learningView() {
  const input = h("input", { type: "file", accept: ".xlsx", style: "display:none" });
  const err = h("p", { class: "err", style: "margin:8px 0 0" });
  const pick = async (f) => {
    if (!f) return;
    if (!/\.xlsx$/i.test(f.name)) { err.textContent = "Please choose the .xlsx file exported from the LMS."; return; }
    err.textContent = ""; drop.classList.add("busy"); dropTxt.textContent = `Reading ${f.name}…`;
    try { LX = await lxRead(f); renderRoute(); } catch (e) { err.textContent = e.message; drop.classList.remove("busy"); dropTxt.textContent = "Drop the file here, or click to choose it"; }
  };
  input.addEventListener("change", () => pick(input.files[0]));
  const dropTxt = h("b", {}, "Drop the file here, or click to choose it");
  const drop = h("div", { class: "lx-drop", role: "button", tabindex: 0, onclick: () => input.click(), onkeydown: (e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), input.click()),
    ondragover: (e) => { e.preventDefault(); drop.classList.add("over"); }, ondragleave: () => drop.classList.remove("over"),
    ondrop: (e) => { e.preventDefault(); drop.classList.remove("over"); pick(e.dataTransfer.files[0]); } },
    h("div", { class: "lx-ico", "aria-hidden": "true" }, "⇪"), dropTxt, h("span", { class: "small muted" }, "The “course-enrollments” Excel (.xlsx) exported from the LMS"));
  const uploader = h("div", { class: "card" }, h("h2", {}, LX ? "Upload a newer export" : "Upload the LMS export"),
    h("p", { class: "muted small", style: "margin:4px 0 12px" }, "Export course enrollments from the LMS, then upload the file here. It is read in this browser only — nothing is saved to the app — so upload it again whenever you open this page after a refresh."),
    drop, input, err);
  if (!LX) return shell(h("div", {}, pageHead("LMS", "Course enrollments from the LMS: who finished, who is behind, who is overdue."), uploader), "#/learning");
  return shell(h("div", {}, pageHead("LMS", `${LX.file} · ${LX.rows.length} learners · read ${fmtDateTime(LX.at.toISOString().slice(0, 19).replace("T", " "))}`,
    h("button", { class: "btn ghost sm", onclick: () => input.click() }, "Upload another file"), h("button", { class: "btn teal sm", onclick: () => lxReport(LX) }, "Export to Excel"), input),
    err, lxDashboard(LX)), "#/learning");
}

function lxDashboard(X) {
  const R = X.rows, n = R.length, today = lxToday();
  const done = R.filter((r) => r.completed).length, prog = R.filter((r) => !r.completed && r.progress > 0).length, notStarted = R.filter((r) => !r.completed && r.progress === 0).length;
  const overdue = R.filter((r) => r.overdue), avg = n ? Math.round((10 * R.reduce((s, r) => s + r.progress, 0)) / n) / 10 : null;
  const pctOf = (k) => (n ? Math.round((1000 * k) / n) / 10 : 0);
  const soon = R.filter((r) => !r.completed && r.due && r.due >= today && r.due - today <= 7 * 864e5);
  const dues = [...new Set(R.filter((r) => r.due).map((r) => r.due.getTime()))].sort();
  const dueText = dues.length === 1 ? `Due ${fmtDate(new Date(dues[0]).toISOString().slice(0, 10))}` : dues.length ? `${dues.length} due dates` : "No due dates";

  const kpis = h("div", { class: "grid g4" },
    h("div", { class: "kpi tealk" }, h("div", { class: "v" }, n), h("div", { class: "l" }, `Learners enrolled · ${dueText}`)),
    h("div", { class: "kpi" }, h("div", { class: "v", style: "color:var(--good)" }, `${pctOf(done)}%`), h("div", { class: "l" }, `Completed · ${done} of ${n}`)),
    h("div", { class: "kpi tank" }, h("div", { class: "v" }, notStarted + prog), h("div", { class: "l" }, `Not finished · ${notStarted} not started, ${prog} in progress`)),
    h("div", { class: "kpi" + (overdue.length ? " lx-bad" : "") }, h("div", { class: "v" }, overdue.length), h("div", { class: "l" }, overdue.length ? `Overdue · past the due date, not finished` : "Overdue · none")));

  // status split (one stacked bar) + per department
  const split = [["Completed", done], ["In Progress", prog], ["Not Started", notStarted]];
  const stack = h("div", {},
    h("div", { class: "lx-stack" }, split.filter(([, v]) => v).map(([k, v]) => h("i", { style: `width:${(100 * v) / n}%;background:${lxColor(k)}`, title: `${k}: ${v} (${pctOf(v)}%)` }, (100 * v) / n >= 8 ? `${pctOf(v)}%` : ""))),
    h("div", { class: "ch-legend", style: "margin-top:10px" }, split.map(([k, v]) => h("span", {}, h("i", { style: `background:${lxColor(k)}` }), `${k} · ${v}`))));
  const roll = (keyFn) => { const m = new Map(); for (const r of R) { const k = keyFn(r) || "Not set"; const g = m.get(k) || { name: k, n: 0, done: 0, prog: 0, ns: 0, over: 0, sum: 0 }; g.n++; g.sum += r.progress; if (r.completed) g.done++; else if (r.progress > 0) g.prog++; else g.ns++; if (r.overdue) g.over++; m.set(k, g); }
    return [...m.values()].map((g) => ({ ...g, rate: Math.round((1000 * g.done) / g.n) / 10, avg: Math.round((10 * g.sum) / g.n) / 10 })).sort((a, b) => b.n - a.n); };
  const depts = roll((r) => r.dept);
  const byDept = stackbars(depts.map((g) => ({ label: g.name, total: g.n, parts: [{ value: g.done, color: lxColor("Completed"), label: "Completed" }, { value: g.prog, color: lxColor("In Progress"), label: "In progress" }, { value: g.ns, color: lxColor("Not Started"), label: "Not started" }] })),
    LX_STATUS.map(([k, c]) => ({ label: k, color: c })));
  const deptNote = depts.find((g) => g.name === "Not set");
  const courses = roll((r) => r.course).filter((g) => g.name !== "Not set");

  // progress bands
  const bands = [["0%", (r) => r.progress === 0], ["1–49%", (r) => r.progress > 0 && r.progress < 50], ["50–99%", (r) => r.progress >= 50 && r.progress < 100], ["100%", (r) => r.progress >= 100]]
    .map(([label, f], i) => ({ label, value: R.filter(f).length, color: ["#eb6834", "#eda100", "#2a78d6", "#1baf7a"][i] }));

  // follow-up list: not finished, overdue first, then lowest progress
  const follow = R.filter((r) => !r.completed).sort((a, b) => (b.overdue - a.overdue) || a.progress - b.progress || a.user.localeCompare(b.user));
  const copyEmails = (list, what) => { const t = list.map((r) => r.email).filter(Boolean).join("; "); navigator.clipboard?.writeText(t).then(() => toast(`${list.filter((r) => r.email).length} ${what} emails copied`), () => toast("Could not copy")); };

  const statusChip = (r) => h("span", { class: `chip ${r.completed ? "good" : r.progress > 0 ? "warn" : "bad"}` }, r.status);
  const progCell = (r) => h("div", { class: "lx-prog" }, h("div", { class: "lx-track" }, h("i", { style: `width:${r.progress}%;background:${r.completed ? lxColor("Completed") : r.progress > 0 ? lxColor("In Progress") : lxColor("Not Started")}` })), h("span", {}, `${r.progress}%`));
  const dueCell = (r) => (r.due ? h("span", { class: r.overdue ? "lx-over" : "" }, fmtDate(r.due.toISOString().slice(0, 10)), r.overdue && h("div", { class: "small" }, `${Math.floor((today - r.due) / 864e5)} day${Math.floor((today - r.due) / 864e5) === 1 ? "" : "s"} overdue`)) : "—");
  const learners = grid({
    rows: R.map((r) => ({ ...r, dueKey: r.due ? r.due.getTime() : 0, lessons: r.total ? `${r.done}/${r.total}` : "" })), sort: { key: "progress", dir: 1 }, maxHeight: "600px",
    searchIn: (r) => `${r.user} ${r.email} ${r.dept} ${r.course}`,
    filters: [{ key: "status", label: "statuses" }, { key: "dept", label: "departments" }, ...(courses.length ? [{ key: "course", label: "courses" }] : []), { key: "overdueTxt", label: "due states", get: (r) => (r.completed ? "Completed" : r.overdue ? "Overdue" : "Not yet due") }],
    cols: [{ key: "user", label: "Learner", render: (r) => h("span", {}, h("b", {}, r.user), r.email && h("div", { class: "small muted" }, r.email)) },
      { key: "dept", label: "Department" }, ...(courses.length ? [{ key: "course", label: "Course" }] : []), { key: "status", label: "Status", render: statusChip },
      { key: "progress", label: "Progress", num: true, render: progCell }, { key: "done", label: "Lessons", num: true, render: (r) => r.lessons || "—" }, { key: "dueKey", label: "Due date", render: dueCell }],
  });

  return h("div", {},
    X.warnings.length > 0 && h("div", { class: "notice" }, X.warnings.join(" ")),
    kpis,
    h("div", { class: "grid g2", style: "margin-top:16px;align-items:start" },
      chCard("Where everyone is", `Status of all ${n} learners · average progress ${fmtPct(avg)}`, stack,
        h("div", { style: "margin-top:16px" }, hbars(bands, { fmt: (v) => `${v} (${pctOf(v)}%)` }))),
      chCard("By department", deptNote ? `${deptNote.n} of ${n} learners have no department in the LMS (“Not set”).` : "Completed / in progress / not started per department.", byDept,
        h("div", { class: "table-wrap", style: "margin-top:12px" }, h("table", { class: "dtable" }, h("thead", {}, h("tr", {}, ["Department", "Learners", "Completed", "Overdue", "Avg progress"].map((x) => h("th", {}, x)))),
          h("tbody", {}, depts.map((g) => h("tr", {}, h("td", {}, h("b", {}, g.name)), h("td", {}, g.n), h("td", {}, `${g.done} · ${g.rate}%`), h("td", { class: g.over ? "lx-over" : "" }, g.over), h("td", {}, `${g.avg}%`)))))))),
    courses.length > 1 && chCard("By course", "Completion rate per course.", hbars(courses.map((g) => ({ label: g.name, value: g.rate, sub: `${g.done}/${g.n}` })), { pctScale: true, fmt: (v) => `${v}%` })),
    h("div", { class: "card" },
      h("div", { class: "row spread" }, h("h2", {}, `Needs follow-up (${follow.length})`),
        follow.length > 0 && h("div", { class: "row" },
          overdue.length > 0 && h("button", { class: "btn ghost sm", onclick: () => copyEmails(overdue, "overdue") }, `Copy ${overdue.length} overdue emails`),
          h("button", { class: "btn ghost sm", onclick: () => copyEmails(follow, "not-finished") }, `Copy all ${follow.length} emails`))),
      h("p", { class: "muted small", style: "margin:4px 0 10px" }, follow.length ? `Everyone who has not finished${overdue.length ? `, overdue first (${overdue.length} past the due date)` : ""}${soon.length ? ` · ${soon.length} due within 7 days` : ""}. Copy the emails to send a reminder.` : "Everyone has finished. 🎉"),
      follow.length > 0 && h("div", { class: "table-wrap", style: "max-height:420px;overflow:auto" }, h("table", { class: "dtable" }, h("thead", {}, h("tr", {}, ["Learner", "Department", "Status", "Progress", "Due date"].map((x) => h("th", {}, x)))),
        h("tbody", {}, follow.map((r) => h("tr", {}, h("td", {}, h("b", {}, r.user), h("div", { class: "small muted" }, r.email)), h("td", {}, r.dept), h("td", {}, statusChip(r)), h("td", {}, progCell(r)), h("td", {}, dueCell(r)))))))),
    h("div", { class: "card" }, h("h2", {}, "All learners"), h("p", { class: "muted small", style: "margin:4px 0 10px" }, "Search, filter by status, department or due state, and sort any column."), learners.el));
}

function lxReport(X) {
  const R = X.rows, n = R.length, done = R.filter((r) => r.completed).length, over = R.filter((r) => r.overdue).length;
  const avg = n ? Math.round((10 * R.reduce((s, r) => s + r.progress, 0)) / n) / 10 : null;
  const d = (r) => (r.due ? ymd(r.due) : "");
  return hmReport({
    file: xFileName("LMS_Course_Enrollments"), title: "LMS · Course Enrollments", period: `From ${X.file}`, scope: "All learners in the export",
    kpis: [{ label: "Learners", value: n, tone: "ink" }, { label: "Completed", value: done, tone: "good" }, { label: "Completion rate", value: n ? Math.round((1000 * done) / n) / 10 : null, pct: true, tone: "teal" },
      { label: "Not finished", value: n - done, tone: "tan" }, { label: "Overdue", value: over, tone: over ? "bad" : "card" }, { label: "Average progress", value: avg, pct: true, tone: "card" }],
    sections: [
      xRollup("By status", null, R, (r) => r.status, { label: "Status", count: "Learners", pctFn: (r) => r.progress, pctLabel: "Avg progress" }),
      xRollup("By department", null, R, (r) => r.dept, { label: "Department", count: "Learners", pctFn: (r) => r.progress, pctLabel: "Avg progress" }),
      ...(R.some((r) => r.course) ? [xRollup("By course", null, R, (r) => r.course, { label: "Course", count: "Learners", pctFn: (r) => r.progress, pctLabel: "Avg progress" })] : []),
    ],
    sheets: [
      { name: "Needs follow-up", title: "Not finished (overdue first)", rows: R.filter((r) => !r.completed).sort((a, b) => (b.overdue - a.overdue) || a.progress - b.progress), summary: plural(n - done, "learner"),
        cols: [{ label: "Learner", get: (r) => r.user, bold: true, width: 28 }, { label: "Email", get: (r) => r.email, width: 32 }, { label: "Department", get: (r) => r.dept, width: 16 },
          { label: "Status", get: (r) => r.status, width: 14 }, { label: "Progress", get: (r) => r.progress, type: "pct" }, { label: "Lessons", get: (r) => (r.total ? `${r.done}/${r.total}` : ""), width: 9 },
          { label: "Due date", get: d, type: "date" }, { label: "Overdue", get: (r) => (r.overdue ? "Yes" : "No"), type: "yesno", yesGood: false }] },
      { name: "All learners", title: "Every learner in the export", rows: [...R].sort((a, b) => a.user.localeCompare(b.user)), summary: plural(n, "learner"),
        cols: [{ label: "Learner", get: (r) => r.user, bold: true, width: 28 }, { label: "Email", get: (r) => r.email, width: 32 }, { label: "Department", get: (r) => r.dept, width: 16 },
          ...(R.some((r) => r.course) ? [{ label: "Course", get: (r) => r.course, width: 24 }] : []), { label: "Status", get: (r) => r.status, width: 14 }, { label: "Priority", get: (r) => r.priority, width: 10 },
          { label: "Progress", get: (r) => r.progress, type: "pct" }, { label: "Lessons", get: (r) => (r.total ? `${r.done}/${r.total}` : ""), width: 9 }, { label: "Due date", get: d, type: "date" },
          { label: "Overdue", get: (r) => (r.overdue ? "Yes" : "No"), type: "yesno", yesGood: false }] },
    ],
  });
}
