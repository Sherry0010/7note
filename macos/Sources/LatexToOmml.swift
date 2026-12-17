import Foundation

/// Converts common academic LaTeX math into native Word Office Math Markup Language (OMML).
/// Produces real editable equations in Microsoft Word and WPS Office.
enum LatexToOmml {
    static func convert(_ rawLatex: String, displayMode: Bool) -> String {
        let trimmed = rawLatex.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }
        var parser = Parser(trimmed)
        let inner = parser.parseSequence()
        let oMath = "<m:oMath>\(inner)</m:oMath>"
        if displayMode {
            return "<m:oMathPara>\(oMath)</m:oMathPara>"
        }
        return oMath
    }

    static func escapeXML(_ text: String) -> String {
        var out = ""
        out.reserveCapacity(text.count)
        for ch in text {
            switch ch {
            case "&": out.append("&amp;")
            case "<": out.append("&lt;")
            case ">": out.append("&gt;")
            case "\"": out.append("&quot;")
            case "'": out.append("&apos;")
            default: out.append(ch)
            }
        }
        return out
    }

    private static let symbolMap: [String: String] = [
        // Greek lowercase
        "alpha": "α", "beta": "β", "gamma": "γ", "delta": "δ", "epsilon": "ϵ", "varepsilon": "ε",
        "zeta": "ζ", "eta": "η", "theta": "θ", "vartheta": "ϑ", "iota": "ι", "kappa": "κ",
        "lambda": "λ", "mu": "μ", "nu": "ν", "xi": "ξ", "pi": "π", "varpi": "ϖ",
        "rho": "ρ", "varrho": "ϱ", "sigma": "σ", "varsigma": "ς", "tau": "τ", "upsilon": "υ",
        "phi": "ϕ", "varphi": "φ", "chi": "χ", "psi": "ψ", "omega": "ω",
        // Greek uppercase
        "Gamma": "Γ", "Delta": "Δ", "Theta": "Θ", "Lambda": "Λ", "Xi": "Ξ", "Pi": "Π",
        "Sigma": "Σ", "Upsilon": "Υ", "Phi": "Φ", "Psi": "Ψ", "Omega": "Ω",
        // Relations & logic & sets
        "in": "∈", "notin": "∉", "ni": "∋", "subset": "⊂", "subseteq": "⊆", "supset": "⊃", "supseteq": "⊇",
        "cup": "∪", "cap": "∩", "emptyset": "∅", "varnothing": "∅", "setminus": "∖",
        "forall": "∀", "exists": "∃", "nexists": "∄", "neg": "¬", "lnot": "¬", "land": "∧", "lor": "∨",
        "le": "≤", "leq": "≤", "ge": "≥", "geq": "≥", "ne": "≠", "neq": "≠",
        "approx": "≈", "equiv": "≡", "sim": "∼", "simeq": "≃", "cong": "≅", "propto": "∝",
        "ll": "≪", "gg": "≫", "prec": "≺", "succ": "≻", "preceq": "⪯", "succeq": "⪰",
        "mid": "∣", "parallel": "∥", "perp": "⊥", "models": "⊨", "vdash": "⊢",
        // Operators
        "times": "×", "div": "÷", "pm": "±", "mp": "∓", "cdot": "·", "ast": "∗", "star": "⋆",
        "circ": "∘", "bullet": "•", "oplus": "⊕", "otimes": "⊗", "odot": "⊙",
        "infty": "∞", "partial": "∂", "nabla": "∇", "hbar": "ℏ", "ell": "ℓ", "Re": "ℜ", "Im": "ℑ",
        // Dots & arrows
        "dots": "…", "ldots": "…", "cdots": "⋯", "vdots": "⋮", "ddots": "⋱",
        "to": "→", "rightarrow": "→", "leftarrow": "←", "leftrightarrow": "↔",
        "Rightarrow": "⇒", "Leftarrow": "⇐", "Leftrightarrow": "⇔", "iff": "⇔", "implies": "⇒",
        "mapsto": "↦", "uparrow": "↑", "downarrow": "↓", "updownarrow": "↕",
        "Uparrow": "⇑", "Downarrow": "⇓", "Updownarrow": "⇕",
        "uarr": "↑", "darr": "↓", "uArr": "⇑", "dArr": "⇓", "Uarr": "⇑", "Darr": "⇓",
        // Delimiters, braces and spaces
        "lparen": "(", "rparen": ")", "lgroup": "⟮", "rgroup": "⟯", "lmoustache": "⎰", "rmoustache": "⎱",
        "lt": "<", "gt": ">", "lang": "⟨", "rang": "⟩",
        "langle": "⟨", "rangle": "⟩", "lfloor": "⌊", "rfloor": "⌋", "lceil": "⌈", "rceil": "⌉",
        "lvert": "|", "rvert": "|", "vert": "|", "lVert": "‖", "rVert": "‖", "Vert": "‖",
        "lbrace": "{", "rbrace": "}", "lbrack": "[", "rbrack": "]", "backslash": "\\",
        "{": "{", "}": "}", "|": "‖", "%": "%", "&": "&", "#": "#", "_": "_", "$": "$",
        ",": " ", ";": " ", ":": " ", "!": "", "quad": "  ", "qquad": "    ",
    ]

    private static let naryMap: [String: String] = [
        "sum": "∑",
        "prod": "∏",
        "coprod": "∐",
        "int": "∫",
        "iint": "∬",
        "iiint": "∭",
        "oint": "∮",
        "bigcup": "⋃",
        "bigcap": "⋂",
        "bigoplus": "⨁",
        "bigotimes": "⨂",
    ]

    private static let mathcalMap: [Character: String] = [
        "A": "𝒜", "B": "ℬ", "C": "𝒞", "D": "𝒟", "E": "ℰ", "F": "ℱ", "G": "𝒢",
        "H": "ℋ", "I": "ℐ", "J": "𝒥", "K": "𝒦", "L": "ℒ", "M": "ℳ", "N": "𝒩",
        "O": "𝒪", "P": "𝒫", "Q": "𝒬", "R": "ℛ", "S": "𝒮", "T": "𝒯", "U": "𝒰",
        "V": "𝒱", "W": "𝒲", "X": "𝒳", "Y": "𝒴", "Z": "𝒵",
    ]

    private static let mathbbMap: [Character: String] = [
        "C": "ℂ", "E": "𝔼", "H": "ℍ", "N": "ℕ", "P": "ℙ", "Q": "ℚ", "R": "ℝ", "Z": "ℤ",
    ]

    private struct Parser {
        let chars: [Character]
        let bold: Bool
        let font: String?
        var idx = 0

        init(_ s: String, bold: Bool = false, font: String? = nil) {
            self.chars = Array(s)
            self.bold = bold
            self.font = font
        }

        private func mathRun(_ text: String, style: String = "p") -> String {
            guard !text.isEmpty else { return "" }
            let face: String
            if bold || font == "mathbf" { face = "b" }
            else if font == "mathit" { face = "i" }
            else { face = font == nil ? style : "p" }
            let mPr = "<m:rPr><m:sty m:val=\"\(face)\"/></m:rPr>"
            let rPr = "<w:rPr><w:rFonts w:ascii=\"Cambria Math\" w:hAnsi=\"Cambria Math\" w:eastAsia=\"宋体\" w:cs=\"Cambria Math\"/></w:rPr>"
            return "<m:r>\(mPr)\(rPr)<m:t xml:space=\"preserve\">\(escapeXML(text))</m:t></m:r>"
        }

        var isAtEnd: Bool { idx >= chars.count }

        func peek(_ offset: Int = 0) -> Character? {
            let p = idx + offset
            return p < chars.count ? chars[p] : nil
        }

        mutating func skipSpaces() {
            while let c = peek(), c == " " || c == "\t" || c == "\n" || c == "\r" {
                idx += 1
            }
        }

        mutating func readCommandName() -> String {
            // Assumes current char is '\'
            idx += 1
            guard let first = peek() else { return "" }
            if !first.isLetter {
                idx += 1
                return String(first)
            }
            var name = ""
            while let c = peek(), c.isLetter {
                name.append(c)
                idx += 1
            }
            return name
        }

        mutating func readBalancedGroup() -> String {
            skipSpaces()
            guard peek() == "{" else {
                if let c = peek() {
                    if c == "\\" {
                        let cmd = readCommandName()
                        return "\\" + cmd
                    }
                    idx += 1
                    return String(c)
                }
                return ""
            }
            idx += 1 // consume '{'
            var depth = 1
            var out = ""
            while !isAtEnd && depth > 0 {
                let c = chars[idx]
                idx += 1
                if c == "\\" && !isAtEnd {
                    out.append(c)
                    out.append(chars[idx])
                    idx += 1
                    continue
                }
                if c == "{" {
                    depth += 1
                    out.append(c)
                } else if c == "}" {
                    depth -= 1
                    if depth > 0 { out.append(c) }
                } else {
                    out.append(c)
                }
            }
            return out
        }

        mutating func parseSequence(untilRight: Bool = false) -> String {
            var out = ""
            while !isAtEnd {
                skipSpaces()
                if isAtEnd { break }

                // Match the full command so \rightarrow stays inside the delimiters.
                if untilRight, peek() == "\\" {
                    let saved = idx
                    if readCommandName() == "right" { break }
                    idx = saved
                }

                out.append(parseAtomWithScripts())
            }
            return out
        }

        mutating func parseAtomWithScripts() -> String {
            skipSpaces()
            guard !isAtEnd else { return "" }

            // Handle N-ary operators (\sum, \prod, \int, etc.) with optional _ and ^ limits
            if peek() == "\\" {
                let saved = idx
                let cmd = readCommandName()
                if let naryChar = LatexToOmml.naryMap[cmd] {
                    var subXml: String?
                    var supXml: String?
                    while true {
                        skipSpaces()
                        if peek() == "_" {
                            idx += 1
                            subXml = parseAtom(asArgument: true)
                        } else if peek() == "^" {
                            idx += 1
                            supXml = parseAtom(asArgument: true)
                        } else {
                            break
                        }
                    }
                    let subHide = subXml == nil ? "<m:subHide m:val=\"1\"/>" : ""
                    let supHide = supXml == nil ? "<m:supHide m:val=\"1\"/>" : ""
                    let limLoc = (cmd == "int" || cmd == "iint" || cmd == "iiint" || cmd == "oint") ? "subSup" : "undOvr"
                    // Consume immediate operand atom for cleaner n-ary attachment if present
                    return "<m:nary><m:naryPr><m:chr m:val=\"\(escapeXML(naryChar))\"/><m:limLoc m:val=\"\(limLoc)\"/>\(subHide)\(supHide)</m:naryPr><m:sub>\(subXml ?? "")</m:sub><m:sup>\(supXml ?? "")</m:sup><m:e></m:e></m:nary>"
                }
                idx = saved
            }

            let base = parseAtom()
            var subXml: String?
            var supXml: String?

            while true {
                skipSpaces()
                if peek() == "_" && subXml == nil {
                    idx += 1
                    subXml = parseAtom(asArgument: true)
                } else if peek() == "^" && supXml == nil {
                    idx += 1
                    supXml = parseAtom(asArgument: true)
                } else {
                    break
                }
            }

            if let s = subXml, let p = supXml {
                return "<m:sSubSup><m:e>\(base)</m:e><m:sub>\(s)</m:sub><m:sup>\(p)</m:sup></m:sSubSup>"
            } else if let s = subXml {
                return "<m:sSub><m:e>\(base)</m:e><m:sub>\(s)</m:sub></m:sSub>"
            } else if let p = supXml {
                return "<m:sSup><m:e>\(base)</m:e><m:sup>\(p)</m:sup></m:sSup>"
            }
            return base
        }

        mutating func readDelimiterChar() -> String? {
            skipSpaces()
            guard let c = peek() else { return nil }
            let glyph: String
            if c == "\\" {
                guard let mapped = LatexToOmml.symbolMap[readCommandName()], mapped.count == 1 else { return nil }
                glyph = mapped
            } else {
                idx += 1
                glyph = String(c)
            }
            switch glyph {
            case ".": return ""
            case "<": return "⟨"
            case ">": return "⟩"
            default: return glyph
            }
        }

        mutating func parseAtom(asArgument: Bool = false) -> String {
            skipSpaces()
            guard let c = peek() else { return "" }

            if c == "{" {
                let group = readBalancedGroup()
                var sub = Parser(group, bold: bold, font: font)
                return sub.parseSequence()
            }

            if c == "\\" {
                let cmd = readCommandName()
                switch cmd {
                case "frac", "dfrac", "tfrac":
                    let num = parseAtom(asArgument: true)
                    let den = parseAtom(asArgument: true)
                    return "<m:f><m:num>\(num)</m:num><m:den>\(den)</m:den></m:f>"

                case "sqrt":
                    skipSpaces()
                    var degXml = ""
                    var degHide = "<m:degHide m:val=\"1\"/>"
                    if peek() == "[" {
                        idx += 1
                        var degStr = ""
                        while let ch = peek(), ch != "]" {
                            degStr.append(ch)
                            idx += 1
                        }
                        if peek() == "]" { idx += 1 }
                        var dp = Parser(degStr, bold: bold, font: font)
                        degXml = dp.parseSequence()
                        degHide = ""
                    }
                    let rad = parseAtom(asArgument: true)
                    return "<m:rad><m:radPr>\(degHide)</m:radPr><m:deg>\(degXml)</m:deg><m:e>\(rad)</m:e></m:rad>"

                case "left":
                    let start = idx
                    let beg = readDelimiterChar()
                    let inner = parseSequence(untilRight: true)
                    let end = readDelimiterChar()
                    // OMML requires a single delimiter glyph. Keep unfamiliar TeX intact.
                    guard let beg, let end else { return mathRun("\\left" + String(chars[start..<idx])) }
                    return "<m:d><m:dPr><m:begChr m:val=\"\(escapeXML(beg))\"/><m:endChr m:val=\"\(escapeXML(end))\"/></m:dPr><m:e>\(inner)</m:e></m:d>"

                case "middle":
                    let start = idx
                    return mathRun(readDelimiterChar() ?? ("\\middle" + String(chars[start..<idx])))

                case "text", "textrm", "operatorname", "mbox":
                    let txt = readBalancedGroup()
                    return mathRun(txt)

                case "textit":
                    let txt = readBalancedGroup()
                    return mathRun(txt, style: "i")

                case "textbf":
                    let txt = readBalancedGroup()
                    return mathRun(txt, style: "b")

                case "boldsymbol", "bm":
                    var sub = Parser(readBalancedGroup(), bold: true, font: font)
                    return sub.parseSequence()

                case "mathrm", "mathit", "mathbf", "mathcal", "mathbb":
                    // A math alphabet changes the glyphs, but its argument still contains math.
                    var sub = Parser(readBalancedGroup(), bold: bold, font: cmd)
                    return sub.parseSequence()

                case "hat", "bar", "overline", "tilde", "vec", "dot":
                    let inner = parseAtom(asArgument: true)
                    let accChr: String
                    switch cmd {
                    case "hat": accChr = "\u{0302}"
                    case "bar", "overline": accChr = "\u{0304}"
                    case "tilde": accChr = "\u{0303}"
                    case "vec": accChr = "\u{20D7}"
                    default: accChr = "\u{0307}"
                    }
                    return "<m:acc><m:accPr><m:chr m:val=\"\(accChr)\"/></m:accPr><m:e>\(inner)</m:e></m:acc>"

                case "limits", "nolimits", "displaystyle", "textstyle", "scriptstyle", "big", "Big", "bigg", "Bigg", "bigl", "bigr", "Bigl", "Bigr":
                    return ""

                case "\\":
                    return mathRun(" ")

                default:
                    return mathRun(LatexToOmml.symbolMap[cmd] ?? cmd)
                }
            }

            // A bare argument consumes one digit, even in \frac12 or x^23.
            idx += 1
            if c.isNumber && !asArgument {
                var num = String(c)
                while let next = peek(), next.isNumber || next == "." {
                    // Don't consume trailing period if followed by non-digit
                    if next == "." {
                        if let after = peek(1), after.isNumber {
                            num.append(next)
                            idx += 1
                        } else {
                            break
                        }
                    } else {
                        num.append(next)
                        idx += 1
                    }
                }
                return mathRun(num)
            }

            if c.isLetter {
                if font == "mathcal", let glyph = LatexToOmml.mathcalMap[c] { return mathRun(glyph) }
                if font == "mathbb", let glyph = LatexToOmml.mathbbMap[c] { return mathRun(glyph) }
                return mathRun(String(c), style: "i")
            }

            // Operators / punctuation
            let displayChar: String
            switch c {
            case "-": displayChar = "−"
            default: displayChar = String(c)
            }
            return mathRun(displayChar)
        }
    }
}
