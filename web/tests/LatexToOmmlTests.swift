import Foundation

@main
struct LatexToOmmlTests {
    static func main() throws {
        var checks = 0
        var failures = [String]()
        func check(_ value: Bool, _ label: String) {
            checks += 1
            if !value { failures.append(label) }
        }
        func formula(_ text: String) -> String {
            LatexToOmml.convert(text, displayMode: false)
        }

        for (short, grouped) in [
            (#"\frac12"#, #"\frac{1}{2}"#),
            (#"\frac123"#, #"\frac{1}{2}3"#),
            (#"\tfrac 1{23}"#, #"\tfrac{1}{23}"#),
            (#"\dfrac{12}34"#, #"\dfrac{12}{3}4"#),
            (#"\frac\alpha\beta"#, #"\frac{\alpha}{\beta}"#),
            (#"x^23"#, #"x^{2}3"#),
            (#"x_12"#, #"x_{1}2"#),
            (#"\sqrt23"#, #"\sqrt{2}3"#),
            (#"\frac{\sqrt[3]{x_12}}{\frac12}"#, #"\frac{\sqrt[3]{x_{1}2}}{\frac{1}{2}}"#)
        ] {
            check(formula(short) == formula(grouped), short)
        }
        check(formula("12.34").contains(">12.34</m:t>"), "ordinary decimal")
        let arrow = formula(#"\left(x\rightarrow y\right)"#)
        check(arrow.contains(">→</m:t>") && arrow.contains(#"<m:endChr m:val=")"/>"#), "arrow inside parentheses")
        check(formula(#"\left[\left(x\rightarrow y\right)\right]"#) ==
              formula(#"\left[\left(x\to y\right)\right]"#), "nested delimiters")
        check(formula(#"\left(x\rightmost y\right)"#).contains(">rightmost</m:t>"), "longer command")
        let bold = #"<m:sty m:val="b"/>"#
        let alpha = formula(#"\boldsymbol{\alpha}"#)
        check(alpha.contains(">α</m:t>") && alpha.contains(bold), "bold Greek")
        check(formula(#"\bm\alpha"#) == alpha, "ungrouped bold Greek")
        check(formula(#"\boldsymbol{\mathrm{\alpha}}"#) == alpha, "bold survives nested roman style")
        let indexed = formula(#"\mathbf{\alpha_1}"#)
        check(indexed.contains("<m:sSub>") && indexed.contains(">α</m:t>") &&
              indexed.contains(">1</m:t>") && indexed.contains(bold), "bold indexed symbol")
        let italic = formula(#"\mathit{\beta_{\frac12}}"#)
        check(italic.contains("<m:f>") && italic.contains(">β</m:t>") &&
              italic.contains(#"<m:sty m:val="i"/>"#), "nested math italic fraction")
        let upright = formula(#"\mathrm{x_{yz}}w"#)
        check(upright.contains("<m:sSub>") && upright.components(separatedBy: #"<m:sty m:val="p"/>"#).count == 4 &&
              upright.components(separatedBy: #"<m:sty m:val="i"/>"#).count == 2, "roman scope ends at group")
        let text = formula(#"\text{a_1 & b}\textbf{y^2}"#)
        check(text.contains(">a_1 &amp; b</m:t>") && text.contains(">y^2</m:t>") && text.contains(bold),
              "literal text and text styles are preserved")
        let letters = formula(#"\mathbb{R_1}\mathcal{L^{\alpha}}"#)
        check(letters.contains(">ℝ</m:t>") && letters.contains(">ℒ</m:t>") &&
              letters.contains("<m:sSub>") && letters.contains("<m:sSup>") && letters.contains(">α</m:t>"), "math alphabets with scripts")
        for (left, right, start, end) in [
            ("langle", "rangle", "⟨", "⟩"), ("lfloor", "rfloor", "⌊", "⌋"),
            ("lceil", "rceil", "⌈", "⌉"), ("lVert", "rVert", "‖", "‖"),
            ("lvert", "rvert", "|", "|"), ("lbrace", "rbrace", "{", "}"),
            ("lparen", "rparen", "(", ")"), ("lgroup", "rgroup", "⟮", "⟯"),
            ("lmoustache", "rmoustache", "⎰", "⎱"), ("Uparrow", "Downarrow", "⇑", "⇓"),
            ("updownarrow", "Updownarrow", "↕", "⇕"), ("lt", "gt", "⟨", "⟩"),
            ("lang", "rang", "⟨", "⟩"), ("uarr", "darr", "↑", "↓"), ("uArr", "dArr", "⇑", "⇓")
        ] {
            let delimiters = formula("\\left\\\(left) x\\rightarrow y\\right\\\(right)")
            check(delimiters.contains("<m:begChr m:val=\"\(start)\"/>") &&
                  delimiters.contains("<m:endChr m:val=\"\(end)\"/>") && delimiters.contains(">→</m:t>"), left)
        }
        check(formula(#"\left< a\middle|b\right>"#) == formula(#"\left\langle a|b\right\rangle"#),
              "angle and middle delimiters")
        check(formula(#"\left. x\right\rvert"#).contains(#"<m:begChr m:val=""/>"#), "invisible delimiter")
        check(formula(#"x\lt y\gt z"#) == formula("x<y>z"), "ordinary relations are not delimiters")
        for raw in [#"\left\unknown x\right)"#, #"\left(\alpha<y\right\unknown"#] {
            let fallback = formula(raw)
            check(!fallback.contains("<m:dPr>") && fallback.contains(LatexToOmml.escapeXML(raw)),
                  "retain unsupported delimiter expression as literal TeX")
        }
        let nested = formula(#"\boldsymbol{\frac{\alpha_1}{\beta}}\gamma"#)
        check(nested.contains("<m:f>") && nested.contains("<m:sSub>") &&
              nested.contains(">β</m:t>") && nested.components(separatedBy: bold).count == 4, "bold scope")
        let display = LatexToOmml.convert(#"\sin x + \log_{10} y < 12"#, displayMode: true)
        check(display.hasPrefix("<m:oMathPara>") && display.contains(">sin</m:t>") &&
              display.contains(">log</m:t>") && display.contains(">&lt;</m:t>"), "operators and XML escaping")
        _ = try XMLDocument(xmlString: "<test xmlns:m=\"urn:math\" xmlns:w=\"urn:word\">\(nested)\(display)\(arrow)</test>")
        guard failures.isEmpty else {
            print("Failed formula checks", failures)
            exit(1)
        }
        print("\(checks) Word formula checks passed")
    }
}
