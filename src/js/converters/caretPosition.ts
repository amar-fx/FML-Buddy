/**
 * Accurate Caret / Word Position Calculator for Textareas
 * Calculates pixel (left, top) coordinates of a character position inside a textarea.
 */

const properties: (keyof CSSStyleDeclaration)[] = [
  "direction",
  "boxSizing",
  "width",
  "height",
  "overflowX",
  "overflowY",
  "borderTopWidth",
  "borderRightWidth",
  "borderBottomWidth",
  "borderLeftWidth",
  "borderStyle",
  "paddingTop",
  "paddingRight",
  "paddingBottom",
  "paddingLeft",
  "fontStyle",
  "fontVariant",
  "fontWeight",
  "fontStretch",
  "fontSize",
  "fontSizeAdjust",
  "lineHeight",
  "fontFamily",
  "textAlign",
  "textTransform",
  "textIndent",
  "textDecoration",
  "letterSpacing",
  "wordSpacing",
  "tabSize",
  "MozTabSize" as any,
];

let mirrorDiv: HTMLDivElement | null = null;
let mirrorBeforeNode: Text | null = null;
let mirrorSpan: HTMLSpanElement | null = null;

let lastElement: HTMLTextAreaElement | null = null;
let lastClientWidth = -1;
let lastClientHeight = -1;
let lastComputedFontSize = "";
let cachedLineHeight = 20;

export function getCaretCoordinates(
  element: HTMLTextAreaElement,
  position: number
): { top: number; left: number; height: number } {
  if (typeof document === "undefined") {
    return { top: 0, left: 0, height: 20 };
  }

  if (!mirrorDiv) {
    mirrorDiv = document.createElement("div");
    mirrorDiv.id = "fml-caret-position-mirror";
    mirrorBeforeNode = document.createTextNode("");
    mirrorSpan = document.createElement("span");
    mirrorDiv.appendChild(mirrorBeforeNode);
    mirrorDiv.appendChild(mirrorSpan);

    const style = mirrorDiv.style;
    style.whiteSpace = "pre-wrap";
    style.wordWrap = "break-word";
    style.position = "absolute";
    style.visibility = "hidden";
    style.top = "0px";
    style.left = "-9999px";
    style.pointerEvents = "none";

    document.body.appendChild(mirrorDiv);
  }

  const currentWidth = element.clientWidth;
  const currentHeight = element.clientHeight;
  const computed = window.getComputedStyle(element);

  // Only copy expensive CSS styles when element or dimensions change
  if (
    element !== lastElement ||
    currentWidth !== lastClientWidth ||
    currentHeight !== lastClientHeight ||
    computed.fontSize !== lastComputedFontSize
  ) {
    const style = mirrorDiv.style;
    properties.forEach((prop) => {
      // @ts-ignore
      style[prop] = computed[prop];
    });

    cachedLineHeight =
      parseInt(computed.lineHeight, 10) ||
      parseInt(computed.fontSize, 10) * 1.4 ||
      20;

    lastElement = element;
    lastClientWidth = currentWidth;
    lastClientHeight = currentHeight;
    lastComputedFontSize = computed.fontSize;
  }

  if (mirrorBeforeNode && mirrorSpan) {
    mirrorBeforeNode.data = element.value.substring(0, position);
    mirrorSpan.textContent = element.value.substring(position) || ".";
  }

  const rect = element.getBoundingClientRect();
  const spanOffsetLeft = mirrorSpan ? mirrorSpan.offsetLeft : 0;
  const spanOffsetTop = mirrorSpan ? mirrorSpan.offsetTop : 0;

  const left = rect.left + spanOffsetLeft - element.scrollLeft;
  const top = rect.top + spanOffsetTop - element.scrollTop;

  return {
    top,
    left,
    height: cachedLineHeight,
  };
}
