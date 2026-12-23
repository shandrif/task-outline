-- LMS reminder emails: one row per email sent (or failed) from the LMS tab, so the app can show "reminded on …",
-- avoid reminding the same person twice in a day, and count them in the daily email allowance.
CREATE TABLE lms_reminders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL,                  -- learner's address (lower case)
  name TEXT,
  status TEXT NOT NULL,                 -- 'sent' | 'failed'
  progress REAL,
  due_date TEXT,
  course TEXT,
  delivered_to TEXT,                    -- where it really went (differs on the test site, which redirects every email)
  message_id TEXT,
  error TEXT,
  sent_by_name TEXT,
  sent_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX lms_reminders_email ON lms_reminders (email, sent_at);
CREATE INDEX lms_reminders_sent ON lms_reminders (sent_at);
