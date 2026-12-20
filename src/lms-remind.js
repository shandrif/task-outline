// LMS reminder emails (admin, from the LMS tab): a short HM-branded email to each learner who has not finished a course.
// Routes: GET  /api/lms-reminders          who was reminded in the last 30 days, today's allowance, test-site redirect
//         POST /api/lms-reminders/preview  the email one learner would get
//         POST /api/lms-reminders          send to up to 40 learners per request (the page sends bigger lists in parts)
// On the test site REMINDER_REDIRECT (a secret) sends every email to that one address instead of the learner.

const EMAIL = /^[^\s@<>(),;:"\[\]]+@[^\s@<>(),;:"\[\]]+\.[^\s@<>(),;:"\[\]]{2,}$/;
const DAILY = 290;                 // Brevo: 300 emails a day for the whole app (store visit emails included); small margin
const PER_REQUEST = 40;
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const dmy = (d) => (d && /^\d{4}-\d{2}-\d{2}/.test(d) ? `${d.slice(8, 10)}/${d.slice(5, 7)}/${d.slice(0, 4)}` : "");
const F = "font-family:'Segoe UI',Arial,Helvetica,sans-serif;";

export function reminderEmail(l, { course = "", link = "", note = "", senderName = "HM Training Division" } = {}) {
  const today = new Date().toISOString().slice(0, 10);
  const overdue = l.due && l.due < today;
  const what = course ? `“${course}”` : "your assigned training";
  const subject = overdue ? `Overdue: please complete ${course ? course : "your training"} on the LMS` : `Reminder: please complete ${course ? course : "your training"} on the LMS`;
  const pct = Math.max(0, Math.min(100, Number(l.progress) || 0));
  const lessons = l.total ? `${l.done || 0} of ${l.total} lessons` : "";
  const row = (k, v, color) => `<tr><td style="${F}font-size:13px;color:#6F675B;padding:7px 0;width:130px;">${esc(k)}</td><td style="${F}font-size:14px;font-weight:bold;color:${color || "#1D1B17"};padding:7px 0;">${v}</td></tr>`;
  const html = `<!doctype html><html><body style="margin:0;background:#F5EDE3;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#F5EDE3;padding:24px 0;"><tr><td align="center">
<table role="presentation" width="560" cellpadding="0" cellspacing="0" style="max-width:560px;width:100%;background:#FBF7F1;border-radius:14px;overflow:hidden;border:1px solid #E4D6C2;">
<tr><td style="background:#1D1B17;padding:20px 26px;"><div style="${F}color:#fff;font-size:20px;font-weight:bold;">${overdue ? "Your training is overdue" : "Training reminder"}</div><div style="${F}color:#D4B38B;font-size:13px;margin-top:4px;">HM Training Division · LMS</div></td></tr>
<tr><td style="padding:22px 26px 6px;${F}font-size:15px;line-height:1.55;color:#1D1B17;">
<p style="margin:0 0 12px;">Hi ${esc(l.name || "there")},</p>
<p style="margin:0 0 12px;">This is a friendly reminder to complete ${esc(what)} on the LMS${l.due ? (overdue ? `. It was due on <b style="color:#C2564A;">${dmy(l.due)}</b>` : ` by <b>${dmy(l.due)}</b>`) : ""}.</p>
${note ? `<p style="margin:0 0 12px;padding:10px 14px;background:#F5EDE3;border-left:4px solid #D4B38B;border-radius:6px;">${esc(note).replace(/\r?\n/g, "<br>")}</p>` : ""}
</td></tr>
<tr><td style="padding:0 26px;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-top:1px solid #EFE6D9;border-bottom:1px solid #EFE6D9;">
${row("Status", esc(l.status || (pct > 0 ? "In Progress" : "Not Started")), pct > 0 ? "#8A6633" : "#C2564A")}
${row("Progress", `${pct}%${lessons ? ` · ${esc(lessons)}` : ""}`)}
${l.due ? row("Due date", `${dmy(l.due)}${overdue ? " · overdue" : ""}`, overdue ? "#C2564A" : null) : ""}
</table></td></tr>
<tr><td style="padding:16px 26px 4px;"><div style="height:10px;background:#E4D6C2;border-radius:99px;overflow:hidden;"><div style="height:10px;width:${pct}%;background:${pct > 0 ? "#D4B38B" : "#C2564A"};"></div></div></td></tr>
${link ? `<tr><td align="center" style="padding:20px 26px 4px;"><a href="${esc(link)}" style="${F}display:inline-block;background:#2B8A74;color:#fff;text-decoration:none;font-weight:bold;font-size:15px;padding:12px 26px;border-radius:99px;">Open the LMS</a></td></tr>` : ""}
<tr><td style="padding:20px 26px 24px;${F}font-size:13px;color:#6F675B;line-height:1.5;">If you have already finished, thank you and please ignore this email. For help, reply to your trainer.<br><br>${esc(senderName)}<br>HM Training Division</td></tr>
</table></td></tr></table></body></html>`;
  const text = `Hi ${l.name || "there"},\n\nThis is a reminder to complete ${course ? `"${course}"` : "your assigned training"} on the LMS${l.due ? (overdue ? ` (it was due on ${dmy(l.due)})` : ` by ${dmy(l.due)}`) : ""}.\n${note ? `\n${note}\n` : ""}\nProgress: ${pct}%${lessons ? ` (${lessons})` : ""}\n${link ? `Open the LMS: ${link}\n` : ""}\nIf you have already finished, please ignore this email.\n\n${senderName}\nHM Training Division`;
  return { subject, html, text };
}

const cleanOpts = (b, str) => {
  const link = String(b.link ?? "").trim();
  if (link && !/^https:\/\/[^\s"<>]+$/i.test(link)) throw Object.assign(new Error("The LMS link must start with https://"), { status: 400 });
  return { course: str(b.course, 120, "Course name") || "", link, note: str(b.note, 600, "Message") || "" };
};
const cleanLearner = (x) => ({ email: String(x?.email ?? "").trim().toLowerCase(), name: String(x?.name ?? "").trim().slice(0, 120), status: String(x?.status ?? "").trim().slice(0, 30),
  progress: Number.isFinite(+x?.progress) ? Math.max(0, Math.min(100, +x.progress)) : 0, done: Math.max(0, Math.floor(+x?.done || 0)), total: Math.max(0, Math.floor(+x?.total || 0)),
  due: /^\d{4}-\d{2}-\d{2}$/.test(String(x?.due ?? "")) ? x.due : "", course: String(x?.course ?? "").trim().slice(0, 120) });

async function usedToday(env) {
  const r = await env.DB.batch([
    env.DB.prepare("SELECT COALESCE(SUM(recipients),0) n FROM sv_emails WHERE status='sent' AND sent_at >= date('now')"),
    env.DB.prepare("SELECT COUNT(*) n FROM lms_reminders WHERE status='sent' AND sent_at >= date('now')"),
  ]);
  return r[0].results[0].n + r[1].results[0].n;
}

export async function lmsReminderRoutes({ path, method, env, isAdmin, body, bad, HttpError, json, str }) {
  if (!isAdmin) throw new HttpError(403, "Only the admin can send LMS reminders");
  const redirect = String(env.REMINDER_REDIRECT || "").trim().toLowerCase();
  if (path === "/api/lms-reminders" && method === "GET") {
    const rows = (await env.DB.prepare("SELECT email, COALESCE(course,'') course, MAX(sent_at) last, COUNT(*) n FROM lms_reminders WHERE status='sent' AND sent_at >= datetime('now','-30 days') GROUP BY email, COALESCE(course,'')").all()).results;
    const used = await usedToday(env);
    return json({ configured: !!(env.BREVO_API_KEY && env.MAIL_FROM), redirect: redirect || null, left: Math.max(0, DAILY - used), recent: rows });
  }
  if (path === "/api/lms-reminders/preview" && method === "POST") {
    const b = await body(); let o; try { o = cleanOpts(b, str); } catch (e) { throw bad(e.message); }
    const L = cleanLearner(b.learner);
    const mail = reminderEmail(L, { ...o, course: L.course || o.course, senderName: "HM Training Division" });
    return json({ subject: mail.subject, html: mail.html });
  }
  if (path === "/api/lms-reminders" && method === "POST") {
    const b = await body(); let o; try { o = cleanOpts(b, str); } catch (e) { throw bad(e.message); }
    // one email per person per course (a learner's own course title wins over the shared one)
    const seen = new Set(), key = (l) => `${l.email}\n${l.course.toLowerCase()}`;
    const list = (Array.isArray(b.learners) ? b.learners : []).map(cleanLearner).map((l) => ({ ...l, course: l.course || o.course }))
      .filter((l) => EMAIL.test(l.email) && !seen.has(key(l)) && seen.add(key(l)));
    if (!list.length) throw bad("No valid email addresses to send to");
    if (list.length > PER_REQUEST) throw bad(`Send at most ${PER_REQUEST} at a time`);
    if (!env.BREVO_API_KEY || !env.MAIL_FROM) throw new HttpError(503, "Email sending is not set up on this site (no Brevo key).");
    if (redirect && !EMAIL.test(redirect)) throw new HttpError(503, "REMINDER_REDIRECT is not a valid email address");
    const left = DAILY - (await usedToday(env));
    if (list.length > left) throw new HttpError(429, left > 0 ? `Only ${left} more emails can be sent today (the allowance resets at 3:00 Saudi time). Send fewer, or the rest tomorrow.` : "Today’s email allowance is used up. Please send the reminders tomorrow (the allowance resets at 3:00 Saudi time).");
    // not the same person for the same course twice within 20 hours
    const emails = [...new Set(list.map((l) => l.email))];
    const recent = new Set((await env.DB.prepare(`SELECT DISTINCT email, LOWER(COALESCE(course,'')) course FROM lms_reminders WHERE status='sent' AND sent_at >= datetime('now','-20 hours') AND email IN (${emails.map(() => "?").join(",")})`).bind(...emails).all()).results.map((r) => `${r.email}\n${r.course}`));
    const results = [], stmts = [];
    for (const l of list) {
      if (recent.has(key(l))) { results.push({ email: l.email, course: l.course, status: "skipped", reason: "already reminded for this course in the last 20 hours" }); continue; }
      const mail = reminderEmail(l, { ...o, course: l.course, senderName: "HM Training Division" });
      const to = redirect || l.email;
      let status = "sent", messageId = null, error = null;
      try {
        const res = await fetch(env.BREVO_ENDPOINT || "https://api.brevo.com/v3/smtp/email", {   // BREVO_ENDPOINT: local tests only
          method: "POST", headers: { "api-key": env.BREVO_API_KEY, "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify({ sender: { email: env.MAIL_FROM, name: env.MAIL_FROM_NAME || "HM Training Division" }, to: [{ email: to, ...(redirect ? {} : { name: l.name || undefined }) }],
            subject: redirect ? `[TEST · for ${l.email}] ${mail.subject}` : mail.subject, htmlContent: mail.html, textContent: mail.text, tags: ["lms-reminder"] }),
        });
        const out = await res.json().catch(() => ({}));
        if (res.ok) messageId = out.messageId || null; else { status = "failed"; error = `${res.status} ${out.code || ""} ${out.message || ""}`.trim().slice(0, 300); }
      } catch (e) { status = "failed"; error = String(e?.message || e).slice(0, 300); }
      results.push({ email: l.email, course: l.course, status, error });
      stmts.push(env.DB.prepare("INSERT INTO lms_reminders (email,name,status,progress,due_date,course,delivered_to,message_id,error,sent_by_name) VALUES (?,?,?,?,?,?,?,?,?,?)")
        .bind(l.email, l.name || null, status, l.progress, l.due || null, l.course || null, to, messageId, error, "Admin"));
    }
    if (stmts.length) await env.DB.batch(stmts);
    return json({ results, redirect: redirect || null });
  }
  return null;
}
