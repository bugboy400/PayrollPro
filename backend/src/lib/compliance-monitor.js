function normalizeOfficialComplianceContent(body) {
  const decodeEntity = (value) => value.replace(/&(#x[0-9a-f]+|#\d+|nbsp|amp|quot|apos|lt|gt);/gi, (match, entity) => {
    const key = entity.toLowerCase();
    if (key === "nbsp") return " ";
    if (key === "amp") return "&";
    if (key === "quot") return '"';
    if (key === "apos") return "'";
    if (key === "lt") return "<";
    if (key === "gt") return ">";
    const numeric = key.startsWith("#x") ? parseInt(key.slice(2), 16) : Number(key.slice(1));
    try { return Number.isFinite(numeric) ? String.fromCodePoint(numeric) : match; } catch { return match; }
  });
  const withoutComments = String(body || "").replace(/<!--[\s\S]*?-->/g, " ");
  const withoutNonContent = withoutComments
    .replace(/<(script|style|noscript|svg|header|footer|nav|aside|form|iframe|canvas|template)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<(meta|link|input|button)\b[^>]*>/gi, " ")
    .replace(/<[^>]+>/g, " ");
  return decodeEntity(withoutNonContent)
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .replace(/[\t\r\n]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim()
    .slice(0, 200000);
}


export { normalizeOfficialComplianceContent };
