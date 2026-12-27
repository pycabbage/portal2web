export const SDL_KMOD_LSHIFT = 0x1
export const SDL_KMOD_LCTRL = 0x40

const SC_GROUPS: ReadonlyArray<readonly [number, string]> = [
  [40, "Enter Escape Backspace Tab Space Minus Equal BracketLeft"],
  [48, "BracketRight Backslash"],
  [51, "Semicolon Quote Backquote Comma Period Slash CapsLock"],
  [70, "PrintScreen ScrollLock Pause Insert Home PageUp Delete End PageDown"],
  [79, "ArrowRight ArrowLeft ArrowDown ArrowUp NumLock NumpadDivide"],
  [85, "NumpadMultiply NumpadSubtract NumpadAdd NumpadEnter"],
  [99, "NumpadDecimal IntlBackslash ContextMenu"],
  [103, "NumpadEqual"],
  [224, "ControlLeft ShiftLeft AltLeft MetaLeft ControlRight ShiftRight"],
  [230, "AltRight MetaRight"],
]

const SCANCODES = new Map<string, number>(
  SC_GROUPS.flatMap(([b, s]) =>
    s.split(" ").map((n, i): [string, number] => [n, b + i])
  )
)

const SYMS = new Map<string, number>(
  [
    "Minus:45 Equal:61 BracketLeft:91 BracketRight:93 Backslash:92",
    "Semicolon:59 Quote:39 Backquote:96 Comma:44 Period:46 Slash:47",
    "Delete:127 Enter:13 NumpadEnter:13 Escape:27 Backspace:8 Tab:9 Space:32",
  ]
    .join(" ")
    .split(" ")
    .map((e): [string, number] => {
      const [k, v] = e.split(":")
      return [k, Number(v)]
    })
)

export function sdlKeyFromCode(
  code: string,
  key = ""
): { scancode: number; sym: number } {
  if (/^Key[A-Z]$/.test(code)) {
    const ch = code.charCodeAt(3)
    return { scancode: ch - 61, sym: ch + 32 }
  }
  if (/^(Digit|Numpad)[0-9]$/.test(code)) {
    const np = code[0] === "N"
    const d = code.charCodeAt(np ? 6 : 5) - 48
    const base = np ? 88 : 29
    return { scancode: d ? base + d : base + 10, sym: 48 + d }
  }
  const fn = /^F([1-9]|1[0-2])$/.exec(code)
  const sc = fn ? 57 + Number(fn[1]) : (SCANCODES.get(code) ?? 0)
  const sym = SYMS.get(code)
  if (sym !== undefined) {
    return { scancode: sc, sym }
  }
  return sc
    ? { scancode: sc, sym: (sc | 0x40_00_00_00) >>> 0 }
    : { scancode: 0, sym: key ? key.charCodeAt(0) : 0 }
}

export function sdlModFromEvent(e: {
  code?: string
  shiftKey?: boolean
  ctrlKey?: boolean
  altKey?: boolean
  metaKey?: boolean
}): number {
  const c = e.code ?? ""
  return (
    (e.shiftKey ? (c === "ShiftRight" ? 2 : 1) : 0) |
    (e.ctrlKey ? (c === "ControlRight" ? 0x80 : 0x40) : 0) |
    (e.altKey ? (c === "AltRight" ? 0x2_00 : 0x1_00) : 0) |
    (e.metaKey ? (c === "MetaRight" ? 0x8_00 : 0x4_00) : 0)
  )
}
