export function formatColleagueTime(value, nowValue = new Date()) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  const now = nowValue instanceof Date ? new Date(nowValue) : new Date(nowValue);
  if (Number.isNaN(now.getTime())) return value;
  const sameDay = date.toDateString() === now.toDateString();
  if (sameDay) return date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
  const startOfWeek = new Date(now);
  const day = startOfWeek.getDay() || 7;
  startOfWeek.setHours(0, 0, 0, 0);
  startOfWeek.setDate(startOfWeek.getDate() - day + 1);
  if (date >= startOfWeek && date <= now) return date.toLocaleDateString('zh-CN', { weekday: 'short' });
  return date.toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' });
}
