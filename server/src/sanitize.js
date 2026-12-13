import sanitizeHtml from "sanitize-html";

// Notes are rich text. The server keeps the same small allow-list as the page does, so nothing
// a browser could run is ever stored: no scripts, no event handlers, no foreign images.
const COLOR = [/^#[0-9a-f]{3,8}$/i, /^rgba?\(\s*[\d.]+%?\s*,\s*[\d.]+%?\s*,\s*[\d.]+%?\s*(,\s*[\d.]+\s*)?\)$/i, /^[a-z]{3,20}$/i];
const ASSET = /^[a-f0-9]{32}$/;

// table cells keep their style (colours are filtered below) and spans of 2 to 50
function cellAttrs(a) {
  const out = {};
  if (a.style) out.style = a.style;
  for (const k of ["colspan", "rowspan"]) if (/^\d{1,2}$/.test(a[k] || "") && +a[k] > 1 && +a[k] <= 50) out[k] = a[k];
  return out;
}

export function cleanNotesHtml(html) {
  return sanitizeHtml(String(html || "").slice(0, 400000), {
    allowedTags: ["b", "strong", "i", "em", "u", "s", "span", "p", "div", "br", "ul", "ol", "li", "img", "a", "font", "blockquote",
      "table", "thead", "tbody", "tfoot", "tr", "th", "td"],
    allowedAttributes: { "*": ["style"], img: ["src", "data-asset", "alt"], a: ["href", "target", "rel"], font: ["color"], td: ["colspan", "rowspan"], th: ["colspan", "rowspan"] },
    allowedStyles: {
      "*": {
        color: COLOR,
        "background-color": COLOR,
        "font-weight": [/^(bold|bolder|normal|[1-9]00)$/],
        "font-style": [/^(italic|normal)$/],
        "text-decoration": [/^[a-z -]{1,40}$/],
        "text-decoration-line": [/^[a-z -]{1,40}$/],
      },
      // table cells: width and height in pixels (set by dragging their borders)
      td: { width: [/^\d{1,4}px$/], height: [/^\d{1,4}px$/] },
      th: { width: [/^\d{1,4}px$/], height: [/^\d{1,4}px$/] },
    },
    allowedSchemes: ["https"],
    allowProtocolRelative: false,
    transformTags: {
      td: (_tag, a) => ({ tagName: "td", attribs: cellAttrs(a) }),
      th: (_tag, a) => ({ tagName: "th", attribs: cellAttrs(a) }),
      // images only from the tracker's own file store
      img: (_tag, a) => (ASSET.test(a["data-asset"] || "")
        ? { tagName: "img", attribs: { src: "/_blob/" + a["data-asset"], "data-asset": a["data-asset"], alt: String(a.alt || "").slice(0, 200) } }
        : { tagName: "img", attribs: {} }),
      // links: https or the tracker's own files, always in a new tab
      a: (_tag, a) => {
        const h = String(a.href || "");
        const ok = /^https:\/\/[^\s"'<>]+$/i.test(h) || /^\/_blob\/[a-f0-9]{32}$/.test(h);
        return { tagName: "a", attribs: ok ? { href: h, target: "_blank", rel: "noopener noreferrer" } : {} };
      },
    },
    exclusiveFilter: (frame) => frame.tag === "img" && !frame.attribs.src,
  });
}
