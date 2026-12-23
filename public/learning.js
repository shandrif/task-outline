/* LMS (course enrollments): upload the "course-enrollments" Excel exported from the LMS and see who has finished, who is
   behind and who is overdue. Several courses can be loaded at once: each export file gets a course title.
   The files are read in this browser only: nothing is uploaded to the server or saved.
   Shown only when the server turns the feature on (LMS_UPLOAD=1). Loaded after app.js, report.js and charts.js. */
"use strict";

let LX = null;   // what this browser session has read: { courses: [{ title, file, at, rows, warnings }], view: "all" | course title }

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

// ---------- upload: a course title for every export file ----------
// staged: [{ title, file, data|null, err|null, reading }]. Several files can be dropped at once; each becomes one course.
function lxUploader(onDone, { modalMode = false } = {}) {
  const staged = [];
  const existing = new Set((LX?.courses || []).map((c) => c.title.toLowerCase()));
  const list = h("div", { class: "lx-staged" }), err = h("p", { class: "err", style: "margin:8px 0 0" });
  const go = h("button", { class: "btn teal" });
  const input = h("input", { type: "file", accept: ".xlsx", multiple: true, style: "display:none" });
  let target = null;   // a staged row waiting for its file (its own "Choose file" button)
  const add = (files) => {
    err.textContent = "";
    for (const f of files) {
      if (!/\.xlsx$/i.test(f.name)) { err.textContent = `${f.name} is not an .xlsx file — please choose the Excel exported from the LMS.`; continue; }
      let row = target && !target.file ? target : staged.find((x) => !x.file); target = null;
      if (!row) { row = { title: "" }; staged.push(row); }
      row.file = f; row.data = null; row.err = null; row.reading = true;
      lxRead(f).then((d) => {
        row.data = d;
        // suggest a title from the file's own "Course" column when it holds one course only
        const names = [...new Set(d.rows.map((x) => x.course).filter(Boolean))];
        if (!row.title && names.length === 1) row.title = names[0];
      }, (e) => (row.err = /^This |^No learners/.test(e.message) ? e.message : "This file could not be read. Export it again from the LMS and upload that file.")).finally(() => { row.reading = false; draw(); });
    }
    if (!staged.length) staged.push({ title: "" });
    draw();
  };
  input.addEventListener("change", () => { add([...input.files]); input.value = ""; });
  const draw = () => {
    list.replaceChildren(...staged.map((row, i) => {
      const title = h("input", { type: "text", maxlength: 120, value: row.title, placeholder: "e.g. Food Safety Basics", "aria-label": `Course title ${i + 1}`,
        oninput: (e) => { row.title = e.target.value; dupNote.hidden = !isDup(); state(); } });
      const isDup = () => !!row.title.trim() && existing.has(row.title.trim().toLowerCase());
      const dupNote = h("div", { class: "small muted", style: "margin-top:4px", hidden: !isDup() }, "Already loaded — this file will replace it.");
      const fileBox = row.file
        ? h("div", { class: "lx-file" + (row.err ? " bad" : "") }, h("b", {}, row.file.name),
            h("span", { class: "small" + (row.err ? "" : " muted") }, row.reading ? "Reading…" : row.err ? row.err : `${row.data.rows.length} learners${row.data.warnings.length ? " · " + row.data.warnings.join(" ") : ""}`))
        : h("button", { type: "button", class: "btn ghost sm", onclick: () => { target = row; input.multiple = false; input.click(); input.multiple = true; } }, "Choose file");
      return h("div", { class: "lx-srow" },
        h("div", {}, h("label", {}, `Course ${staged.length > 1 ? i + 1 : ""} title`), title, dupNote),
        h("div", {}, h("label", {}, "LMS export file"), fileBox),
        h("button", { type: "button", class: "icon del", title: "Remove", "aria-label": "Remove this course", onclick: () => { staged.splice(i, 1); draw(); } }, "✕"));
    }));
    state();
  };
  const ready = () => staged.filter((r) => r.file || r.title.trim());
  const state = () => {
    const R = ready(), titles = R.map((r) => r.title.trim().toLowerCase());
    const problem = !R.length ? "Add at least one course." : R.some((r) => !r.title.trim()) ? "Give every course a title." : R.some((r) => !r.file) ? "Choose a file for every course."
      : R.some((r) => r.reading) ? "Reading the files…" : R.some((r) => r.err) ? "Fix or remove the file that could not be read." : new Set(titles).size < titles.length ? "Two courses have the same title." : "";
    go.disabled = !!problem; go.title = problem;
    go.textContent = problem && R.length ? problem : `Show analytics${R.length > 1 ? ` · ${R.length} courses` : ""}`;
  };
  go.onclick = () => {
    const at = new Date(), courses = LX ? [...LX.courses] : [];
    for (const r of ready()) {
      const c = { title: r.title.trim(), file: r.file.name, at, sheet: r.data.sheet, warnings: r.data.warnings, rows: r.data.rows.map((x) => ({ ...x, course: r.title.trim() })) };
      const i = courses.findIndex((x) => x.title.toLowerCase() === c.title.toLowerCase());
      if (i >= 0) courses[i] = c; else courses.push(c);
    }
    LX = { courses, view: ready().length === 1 && LX ? ready()[0].title.trim() : "all" };
    onDone();
  };
  const drop = h("div", { class: "lx-drop", role: "button", tabindex: 0, onclick: () => input.click(), onkeydown: (e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), input.click()),
    ondragover: (e) => { e.preventDefault(); drop.classList.add("over"); }, ondragleave: () => drop.classList.remove("over"),
    ondrop: (e) => { e.preventDefault(); drop.classList.remove("over"); add([...e.dataTransfer.files]); } },
    h("div", { class: "lx-ico", "aria-hidden": "true" }, "⇪"), h("b", {}, "Drop the export files here, or click to choose"),
    h("span", { class: "small muted" }, "One “course-enrollments” Excel (.xlsx) per course · you can choose several at once"));
  staged.push({ title: "" }); draw();
  const body = h("div", { class: "stack" }, drop, input, list,
    h("div", { class: "row" }, h("button", { type: "button", class: "btn ghost sm", onclick: () => { staged.push({ title: "" }); draw(); list.lastElementChild?.querySelector("input")?.focus(); } }, "+ Add another course")),
    err);
  return { body, go };
}

async function learningView() {
  if (!LX) {
    const up = lxUploader(() => renderRoute());
    return shell(h("div", {}, pageHead("LMS", "Course enrollments from the LMS: who finished, who is behind, who is overdue."),
      h("div", { class: "card" }, h("h2", {}, "Upload the LMS exports"),
        h("p", { class: "muted small", style: "margin:4px 0 12px" }, "For each course, type its title and add the “course-enrollments” file exported from the LMS. The files are read in this browser only — nothing is saved to the app — so upload them again after a refresh."),
        up.body, h("div", { class: "row", style: "justify-content:flex-end;margin-top:14px" }, up.go))), "#/learning");
  }
  const addCourses = () => {
    const up = lxUploader(() => { closeIt(true); renderRoute(); });
    let closeIt;
    modal("Add courses", up.body, (close) => { closeIt = close; return [h("button", { class: "btn ghost", onclick: () => close(false) }, "Cancel"), up.go]; });
  };
  const C = LX.courses, multi = C.length > 1;
  if (LX.view !== "all" && !C.some((c) => c.title === LX.view)) LX.view = "all";
  const one = LX.view === "all" ? null : C.find((c) => c.title === LX.view);
  const X = one ? { ...one, multi: false, label: one.title } : { rows: C.flatMap((c) => c.rows), warnings: C.flatMap((c) => c.warnings.map((w) => `${c.title}: ${w}`)), multi, label: multi ? "All courses" : C[0].title, courses: C, file: C.map((c) => c.file).join(", ") };
  const tabs = multi && h("div", { class: "lx-tabs", role: "tablist" },
    [["all", `All courses (${C.length})`], ...C.map((c) => [c.title, c.title])].map(([k, l]) =>
      h("button", { type: "button", role: "tab", "aria-selected": String(LX.view === k), class: LX.view === k ? "on" : "", onclick: () => { LX.view = k; renderRoute(); } }, l)));
  const removeCourse = async (c) => {
    if (!(await confirmBox(`Remove “${c.title}”?`, "It is only removed from this page; nothing in the LMS or the app changes. You can add the file again any time.", "Remove", true))) return;
    LX.courses = C.filter((x) => x !== c); if (!LX.courses.length) LX = null; renderRoute();
  };
  const sub = one ? `${one.file} · ${one.rows.length} learners · read ${fmtDateTime(one.at.toISOString().slice(0, 19).replace("T", " "))}`
    : multi ? `${C.length} courses · ${X.rows.length} enrollments · ${new Set(X.rows.map((r) => (r.email || r.user).toLowerCase())).size} people` : `${C[0].file} · ${X.rows.length} learners`;
  return shell(h("div", {}, pageHead(one || !multi ? (one || C[0]).title : "LMS", sub,
    h("button", { class: "btn ghost sm", onclick: addCourses }, "Add courses"),
    one && h("button", { class: "btn ghost sm", onclick: () => removeCourse(one) }, "Remove course"),
    !multi && h("button", { class: "btn ghost sm", onclick: () => removeCourse(C[0]) }, "Start over"),
    h("button", { class: "btn teal sm", onclick: () => lxReport(X) }, "Export to Excel")),
    tabs, lxDashboard(X)), "#/learning");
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
    h("div", { class: "kpi tealk" }, h("div", { class: "v" }, n), h("div", { class: "l" }, X.multi ? `Enrollments · ${new Set(R.map((r) => (r.email || r.user).toLowerCase())).size} people in ${X.courses.length} courses` : `Learners enrolled · ${dueText}`)),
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
  const courses = X.multi ? roll((r) => r.course) : [];
  const dueOf = (title) => { const c = X.courses.find((x) => x.title === title); const d = [...new Set(c.rows.filter((r) => r.due).map((r) => ymd(r.due)))].sort(); return d.length === 1 ? fmtDate(d[0]) : d.length ? `${d.length} dates` : "—"; };
  const courseCard = X.multi && chCard("By course", "Completed / in progress / not started per course. Click a course to see only that course.",
    stackbars(courses.map((g) => ({ label: g.name, total: g.n, parts: [{ value: g.done, color: lxColor("Completed"), label: "Completed" }, { value: g.prog, color: lxColor("In Progress"), label: "In progress" }, { value: g.ns, color: lxColor("Not Started"), label: "Not started" }] })),
      LX_STATUS.map(([k, c]) => ({ label: k, color: c }))),
    h("div", { class: "table-wrap", style: "margin-top:12px" }, h("table", { class: "dtable" }, h("thead", {}, h("tr", {}, ["Course", "Learners", "Completed", "Not finished", "Overdue", "Avg progress", "Due date"].map((x) => h("th", {}, x)))),
      h("tbody", {}, courses.map((g) => h("tr", { class: "clickable", tabindex: 0, onclick: () => { LX.view = g.name; renderRoute(); }, onkeydown: (e) => e.key === "Enter" && (LX.view = g.name, renderRoute()) },
        h("td", {}, h("b", {}, g.name)), h("td", {}, g.n), h("td", {}, `${g.done} · ${g.rate}%`), h("td", {}, g.n - g.done), h("td", { class: g.over ? "lx-over" : "" }, g.over), h("td", {}, `${g.avg}%`), h("td", {}, dueOf(g.name))))))));

  // progress bands
  const bands = [["0%", (r) => r.progress === 0], ["1–49%", (r) => r.progress > 0 && r.progress < 50], ["50–99%", (r) => r.progress >= 50 && r.progress < 100], ["100%", (r) => r.progress >= 100]]
    .map(([label, f], i) => ({ label, value: R.filter(f).length, color: ["#eb6834", "#eda100", "#2a78d6", "#1baf7a"][i] }));

  // follow-up list: not finished, overdue first, then lowest progress
  const follow = R.filter((r) => !r.completed).sort((a, b) => (b.overdue - a.overdue) || a.progress - b.progress || a.user.localeCompare(b.user));
  const copyEmails = (list, what) => { const e = [...new Set(list.map((r) => r.email).filter(Boolean))]; navigator.clipboard?.writeText(e.join("; ")).then(() => toast(`${e.length} ${what} emails copied`), () => toast("Could not copy")); };

  // admin: reminder emails (who was reminded lately is filled in once the server answers)
  const admin = session.role === "admin";
  const remindedCell = new Map();   // "email\ncourse" -> cell
  const remindBtn = admin && follow.some((r) => r.email) && h("button", { class: "btn teal sm", disabled: true }, "Send reminder email");
  if (admin) api("/lms-reminders").then((info) => {
    const last = new Map(info.recent.map((x) => [lxKey(x.email, x.course), x]));
    for (const [email, cell] of remindedCell) { const x = last.get(email); if (x) cell.replaceChildren(h("span", { class: "chip", title: `${x.n} reminder${x.n === 1 ? "" : "s"} in the last 30 days` }, `Reminded ${fmtDate(String(x.last).slice(0, 10))}`)); }
    if (remindBtn) { remindBtn.disabled = false; remindBtn.onclick = () => lxRemind(X, follow, overdue, info, last); }
  }).catch(() => remindBtn && (remindBtn.title = "Could not check the email settings"));
  const remCell = (r) => { const c = h("td", {}); if (r.email) remindedCell.set(lxKey(r.email, r.course), c); return c; };
  const statusChip = (r) => h("span", { class: `chip ${r.completed ? "good" : r.progress > 0 ? "warn" : "bad"}` }, r.status);
  const progCell = (r) => h("div", { class: "lx-prog" }, h("div", { class: "lx-track" }, h("i", { style: `width:${r.progress}%;background:${r.completed ? lxColor("Completed") : r.progress > 0 ? lxColor("In Progress") : lxColor("Not Started")}` })), h("span", {}, `${r.progress}%`));
  const dueCell = (r) => (r.due ? h("span", { class: r.overdue ? "lx-over" : "" }, fmtDate(r.due.toISOString().slice(0, 10)), r.overdue && h("div", { class: "small" }, `${Math.floor((today - r.due) / 864e5)} day${Math.floor((today - r.due) / 864e5) === 1 ? "" : "s"} overdue`)) : "—");
  const learners = grid({
    rows: R.map((r) => ({ ...r, dueKey: r.due ? r.due.getTime() : 0, lessons: r.total ? `${r.done}/${r.total}` : "" })), sort: { key: "progress", dir: 1 }, maxHeight: "600px",
    searchIn: (r) => `${r.user} ${r.email} ${r.dept} ${r.course}`,
    filters: [{ key: "status", label: "statuses" }, { key: "dept", label: "departments" }, ...(X.multi ? [{ key: "course", label: "courses" }] : []), { key: "overdueTxt", label: "due states", get: (r) => (r.completed ? "Completed" : r.overdue ? "Overdue" : "Not yet due") }],
    cols: [{ key: "user", label: "Learner", render: (r) => h("span", {}, h("b", {}, r.user), r.email && h("div", { class: "small muted" }, r.email)) },
      { key: "dept", label: "Department" }, ...(X.multi ? [{ key: "course", label: "Course" }] : []), { key: "status", label: "Status", render: statusChip },
      { key: "progress", label: "Progress", num: true, render: progCell }, { key: "done", label: "Lessons", num: true, render: (r) => r.lessons || "—" }, { key: "dueKey", label: "Due date", render: dueCell }],
  });

  return h("div", {},
    X.warnings.length > 0 && h("div", { class: "notice" }, X.warnings.join(" ")),
    kpis,
    h("div", { class: "grid g2", style: "margin-top:16px;align-items:start" },
      chCard("Where everyone is", `Status of all ${n} ${X.multi ? "enrollments" : "learners"} · average progress ${fmtPct(avg)}`, stack,
        h("div", { style: "margin-top:16px" }, hbars(bands, { fmt: (v) => `${v} (${pctOf(v)}%)` }))),
      chCard("By department", deptNote ? `${deptNote.n} of ${n} learners have no department in the LMS (“Not set”).` : "Completed / in progress / not started per department.", byDept,
        h("div", { class: "table-wrap", style: "margin-top:12px" }, h("table", { class: "dtable" }, h("thead", {}, h("tr", {}, ["Department", "Learners", "Completed", "Overdue", "Avg progress"].map((x) => h("th", {}, x)))),
          h("tbody", {}, depts.map((g) => h("tr", {}, h("td", {}, h("b", {}, g.name)), h("td", {}, g.n), h("td", {}, `${g.done} · ${g.rate}%`), h("td", { class: g.over ? "lx-over" : "" }, g.over), h("td", {}, `${g.avg}%`)))))))),
    courseCard,
    h("div", { class: "card" },
      h("div", { class: "row spread" }, h("h2", {}, `Needs follow-up (${follow.length})`),
        follow.length > 0 && h("div", { class: "row" },
          overdue.length > 0 && h("button", { class: "btn ghost sm", onclick: () => copyEmails(overdue, "overdue") }, `Copy ${new Set(overdue.map((r) => r.email)).size} overdue emails`),
          h("button", { class: "btn ghost sm", onclick: () => copyEmails(follow, "not-finished") }, `Copy all ${new Set(follow.map((r) => r.email)).size} emails`), remindBtn)),
      h("p", { class: "muted small", style: "margin:4px 0 10px" }, follow.length ? `Everyone who has not finished${overdue.length ? `, overdue first (${overdue.length} past the due date)` : ""}${soon.length ? ` · ${soon.length} due within 7 days` : ""}. ${X.multi ? " Someone in two courses is listed once per course." : ""}` : "Everyone has finished. 🎉"),
      follow.length > 0 && h("div", { class: "table-wrap", style: "max-height:420px;overflow:auto" }, h("table", { class: "dtable" }, h("thead", {}, h("tr", {}, ["Learner", ...(X.multi ? ["Course"] : []), "Department", "Status", "Progress", "Due date", ...(admin ? ["Reminder"] : [])].map((x) => h("th", {}, x)))),
        h("tbody", {}, follow.map((r) => h("tr", {}, h("td", {}, h("b", {}, r.user), h("div", { class: "small muted" }, r.email)), X.multi && h("td", {}, r.course), h("td", {}, r.dept), h("td", {}, statusChip(r)), h("td", {}, progCell(r)), h("td", {}, dueCell(r)), admin && remCell(r))))))),
    h("div", { class: "card" }, h("h2", {}, "All learners"), h("p", { class: "muted small", style: "margin:4px 0 10px" }, "Search, filter by status, department or due state, and sort any column."), learners.el));
}

// ---------- reminder emails (admin) ----------
async function lxRemind(X, follow, overdue, info, last) {
  if (!info.configured) return toast("Email sending is not set up on this site (no Brevo key).");
  const withEmail = (list) => list.filter((r) => r.email);
  let who = overdue.length ? "overdue" : "all";
  const weekAgo = Date.now() - 7 * 864e5;
  const recentlyReminded = (r) => { const x = last.get(lxKey(r.email, r.course)); return x && Date.parse(String(x.last).replace(" ", "T") + "Z") >= weekAgo; };
  const course = { value: "" };   // each email names the learner's own course (its title from the upload)
  const link = h("input", { type: "url", maxlength: 300, placeholder: "https://… (optional: adds an “Open the LMS” button)" });
  const note = h("textarea", { rows: 3, maxlength: 600, placeholder: "Optional message, e.g. Please finish by Thursday. Your area manager will follow up." });
  const skip = h("input", { type: "checkbox", checked: true });
  const count = h("b"), skipInfo = h("span", { class: "small muted" });
  const list = () => withEmail(who === "overdue" ? overdue : follow).filter((r) => !(skip.checked && recentlyReminded(r)));
  const preview = h("div", { class: "lx-preview" });
  const sendBtn = h("button", { class: "btn teal" });
  const refresh = () => {
    const n = list().length, base = withEmail(who === "overdue" ? overdue : follow), skipped = base.filter(recentlyReminded).length;
    count.textContent = n; skipInfo.textContent = skipped ? `(${skipped} reminded in the last 7 days)` : "";
    sendBtn.textContent = `Send to ${n}`; sendBtn.disabled = !n || n > info.left;
  };
  const showPreview = async () => {
    const r = list()[0] || withEmail(follow)[0];
    if (!r) return preview.replaceChildren();
    try {
      const p = await api("/lms-reminders/preview", { method: "POST", body: { course: course.value, link: link.value, note: note.value, learner: lxPayload(r) } });
      const fr = h("iframe", { class: "lx-frame", title: "Email preview", sandbox: "" }); fr.srcdoc = p.html;
      preview.replaceChildren(h("div", { class: "small muted", style: "margin-bottom:6px" }, `Preview for ${r.user} · subject: “${info.redirect ? `[TEST · for ${r.email.toLowerCase()}] ` : ""}${p.subject}”`), fr);
    } catch (e) { preview.replaceChildren(h("p", { class: "err" }, e.message)); }
  };
  const whoBtns = h("div", { class: "seg2" }, [["overdue", `Overdue (${withEmail(overdue).length})`], ["all", `All not finished (${withEmail(follow).length})`]].map(([k, l]) =>
    h("button", { type: "button", class: who === k ? "on" : "", disabled: k === "overdue" && !overdue.length, onclick: (e) => { who = k; whoBtns.querySelectorAll("button").forEach((b) => b.classList.toggle("on", b === e.currentTarget)); refresh(); showPreview(); } }, l)));
  skip.addEventListener("change", refresh);
  let t; [link, note].forEach((x) => x.addEventListener("input", () => { clearTimeout(t); t = setTimeout(showPreview, 500); }));
  const status = h("div", { class: "stack" });
  const body = h("div", { class: "stack" },
    info.redirect && h("div", { class: "notice", style: "margin:0" }, `Test site: every reminder goes to ${info.redirect}, not to the learners.`),
    h("div", {}, h("label", {}, "Send to"), whoBtns),
    h("label", { class: "row", style: "font-weight:700;gap:8px" }, skip, "Skip people reminded for this course in the last 7 days", skipInfo),
    X.multi && h("p", { class: "small muted", style: "margin:0" }, "Each email names the learner's course. Someone behind in two courses gets one email per course."),
    h("div", {}, h("label", {}, "LMS link"), link),
    h("div", {}, h("label", {}, "Message"), note),
    preview,
    h("p", { class: "small muted", style: "margin:0" }, h("span", {}, "Recipients: "), count, ` · ${info.left} emails left today (shared with store visit emails). Each person gets their own email with their progress and due date; nobody sees the other addresses.`),
    status);
  refresh(); showPreview();
  await modal("Send reminder email", body, (close) => {
    sendBtn.onclick = async () => {
      const L = list(); if (!L.length) return;
      if (!(await confirmBox(`Send ${L.length} reminder email${L.length === 1 ? "" : "s"}?`, info.redirect ? `Test site: all ${L.length} go to ${info.redirect}.` : `Each of the ${L.length} learners gets one email at their LMS address.`, "Send"))) return;
      sendBtn.disabled = true;
      const tally = { sent: 0, failed: 0, skipped: 0 }, errs = [];
      for (let i = 0; i < L.length; i += 40) {
        status.replaceChildren(h("p", { class: "small", style: "margin:0" }, `Sending ${Math.min(i + 40, L.length)} of ${L.length}…`));
        try {
          const r = await api("/lms-reminders", { method: "POST", body: { course: course.value, link: link.value, note: note.value, learners: L.slice(i, i + 40).map(lxPayload) } });
          for (const x of r.results) { tally[x.status]++; if (x.status === "failed") errs.push(`${x.email}: ${x.error}`); }
        } catch (e) { errs.push(e.message); break; }
      }
      status.replaceChildren(h("div", { class: "notice", style: "margin:0" }, `Sent ${tally.sent}${tally.skipped ? ` · skipped ${tally.skipped} (already reminded for that course in the last 20 hours)` : ""}${tally.failed ? ` · ${tally.failed} failed` : ""}.`),
        ...errs.slice(0, 8).map((e) => h("p", { class: "err small", style: "margin:0" }, e)));
      toast(`Reminders sent: ${tally.sent}`);
      sendBtn.textContent = "Done"; sendBtn.disabled = false; sendBtn.onclick = () => { close(true); renderRoute(); };
    };
    return [h("button", { class: "btn ghost", onclick: () => { close(false); renderRoute(); } }, "Close"), sendBtn];
  });
}
const lxKey = (email, course) => `${String(email).toLowerCase()}\n${String(course || "").toLowerCase()}`;
const lxPayload = (r) => ({ email: r.email, name: r.user, course: r.course, status: r.status, progress: r.progress, done: r.done, total: r.total, due: r.due ? ymd(r.due) : "" });

function lxReport(X) {
  const R = X.rows, n = R.length, done = R.filter((r) => r.completed).length, over = R.filter((r) => r.overdue).length;
  const avg = n ? Math.round((10 * R.reduce((s, r) => s + r.progress, 0)) / n) / 10 : null;
  const d = (r) => (r.due ? ymd(r.due) : "");
  return hmReport({
    file: xFileName(X.multi ? "LMS_Course_Enrollments" : `LMS_${X.label}`), title: `LMS · ${X.label}`, period: `From ${X.file}`, scope: X.label,
    kpis: [{ label: "Learners", value: n, tone: "ink" }, { label: "Completed", value: done, tone: "good" }, { label: "Completion rate", value: n ? Math.round((1000 * done) / n) / 10 : null, pct: true, tone: "teal" },
      { label: "Not finished", value: n - done, tone: "tan" }, { label: "Overdue", value: over, tone: over ? "bad" : "card" }, { label: "Average progress", value: avg, pct: true, tone: "card" }],
    sections: [
      xRollup("By status", null, R, (r) => r.status, { label: "Status", count: "Learners", pctFn: (r) => r.progress, pctLabel: "Avg progress" }),
      xRollup("By department", null, R, (r) => r.dept, { label: "Department", count: "Learners", pctFn: (r) => r.progress, pctLabel: "Avg progress" }),
      ...(X.multi ? [xRollup("By course", null, R, (r) => r.course, { label: "Course", count: "Learners", pctFn: (r) => r.progress, pctLabel: "Avg progress" })] : []),
    ],
    sheets: [
      { name: "Needs follow-up", title: "Not finished (overdue first)", rows: R.filter((r) => !r.completed).sort((a, b) => (b.overdue - a.overdue) || a.progress - b.progress), summary: plural(n - done, "learner"),
        cols: [{ label: "Learner", get: (r) => r.user, bold: true, width: 28 }, { label: "Email", get: (r) => r.email, width: 32 }, ...(X.multi ? [{ label: "Course", get: (r) => r.course, width: 24 }] : []), { label: "Department", get: (r) => r.dept, width: 16 },
          { label: "Status", get: (r) => r.status, width: 14 }, { label: "Progress", get: (r) => r.progress, type: "pct" }, { label: "Lessons", get: (r) => (r.total ? `${r.done}/${r.total}` : ""), width: 9 },
          { label: "Due date", get: d, type: "date" }, { label: "Overdue", get: (r) => (r.overdue ? "Yes" : "No"), type: "yesno", yesGood: false }] },
      { name: "All learners", title: "Every learner in the export", rows: [...R].sort((a, b) => a.user.localeCompare(b.user)), summary: plural(n, "learner"),
        cols: [{ label: "Learner", get: (r) => r.user, bold: true, width: 28 }, { label: "Email", get: (r) => r.email, width: 32 }, { label: "Department", get: (r) => r.dept, width: 16 },
          ...(X.multi ? [{ label: "Course", get: (r) => r.course, width: 24 }] : []), { label: "Status", get: (r) => r.status, width: 14 }, { label: "Priority", get: (r) => r.priority, width: 10 },
          { label: "Progress", get: (r) => r.progress, type: "pct" }, { label: "Lessons", get: (r) => (r.total ? `${r.done}/${r.total}` : ""), width: 9 }, { label: "Due date", get: d, type: "date" },
          { label: "Overdue", get: (r) => (r.overdue ? "Yes" : "No"), type: "yesno", yesGood: false }] },
    ],
  });
}
