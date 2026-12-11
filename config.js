export const config = {
  port: Number(process.env.PORT || 3000),
  apiToken: process.env.API_TOKEN || "",
  sessionDirectory: process.env.SESSION_DIRECTORY || "./sessions",
  maxWarnings: 3,
  spamWindowMs: 10_000,
  spamMessageLimit: 6,
  linkPattern: /(https?:\/\/|www\.)\S+/i,
  // Add or remove words according to the group's language and rules.
  blockedWords: []
};

export const messages = {
  fa: {
    warning: "⚠️ پیام شما با قوانین امنیتی گروه سازگار نبود. اخطار: {count}/{max}",
    removed: "⛔ پیام به دلیل نقض قوانین گروه حذف شد.",
    adminOnly: "این دستور فقط برای مدیران گروه است.",
    enabled: "✅ محافظت ضدلینک فعال شد.",
    disabled: "🔕 محافظت ضدلینک غیرفعال شد.",
    status: "🛡️ وضعیت امنیتی SENTINEL-X\nضدلینک: {antiLink}\nضداسپم: فعال"
  },
  en: {
    warning: "⚠️ Your message violated the group rules. Warning: {count}/{max}",
    removed: "⛔ Message removed for violating group rules.",
    adminOnly: "This command is for group admins only.",
    enabled: "✅ Anti-link protection enabled.",
    disabled: "🔕 Anti-link protection disabled.",
    status: "🛡️ SENTINEL-X security status\nAnti-link: {antiLink}\nAnti-spam: enabled"
  }
};
