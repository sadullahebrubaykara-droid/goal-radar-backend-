function dakikaOku(value) {
  if (value === "HT") return 45;
  const s = String(value ?? "0").replace(/['’]/g, "");
  const p = s.split("+").map(Number);
  return (p[0] || 0) + (p[1] || 0);
}

function olasilik(dakika) {
  const kalan = Math.max(0, dakika);
  return Math.round((1 - Math.exp(-0.022 * kalan)) * 100);
}

function analyzeMatch(m) {
  const status = String(m.status || "").toUpperCase();
  const minute = dakikaOku(m.minute);
  const ilkYari = ["FT", "AET", "PENS", "HT"].includes(status)
    ? 0 : olasilik(Math.max(0, 48 - minute));
  const mac = ["FT", "AET", "PENS", "CANCELLED"].includes(status)
    ? 0 : olasilik(Math.max(0, 95 - minute));

  return {
    first_half_goal_probability: ilkYari,
    first_half_goal: ilkYari >= 50 ? "OLUR" : "OLMAZ",
    first_half_color: ilkYari >= 50 ? "green" : "red",
    remaining_goal_probability: mac,
    remaining_goal: mac >= 50 ? "OLUR" : "OLMAZ",
    remaining_goal_color: mac >= 50 ? "green" : "red"
  };
}

module.exports = { analyzeMatch };
