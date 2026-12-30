import Foundation
import Testing
#if canImport(AISpace)
@testable import AISpace
#endif

struct ChatMarkdownTests {
    @Test func tableKeepsColumnsRowsAndInlineFormatting() throws {
        let nodes = ChatMarkdown.parse("""
        当前空间整体正常。

        | 项目 | 状态 |
        | :--- | ---: |
        | 空间主服务 | 正常 |
        | 应用服务 | **47/47 在线** |
        | 定时任务 | 共 114 个，92 个启用 |
        """)
        #expect(nodes.count == 2)
        let table = nodes[1]
        guard case .table(let columns) = table.kind else { Issue.record("expected a native table"); return }
        #expect(columns.count == 2)
        #expect(columns[1].alignment == .right)
        #expect(table.children.count == 4)
        #expect(table.children[0].kind == .tableHeaderRow)
        let status = try #require(table.children[2].children.last)
        #expect(String(status.text.characters) == "47/47 在线")
        #expect(status.text.runs.first?.inlinePresentationIntent?.contains(.stronglyEmphasized) == true)
    }

    @Test func tableColumnsAreAsWideAsTheirLongestCell() throws {
        let table = try #require(ChatMarkdown.parse("""
        | # | Note | 备注 |
        | --- | --- | --- |
        | 1 | Wrap long table text | 中文 |
        | 22 | 短 | 这一列全是中文 |
        """).first)
        // "#"/"22" stay at the minimum; Latin characters count once, CJK twice.
        #expect(table.tableColumnWidths(3, character: 7, minimum: 40) == [40, 140, 98])
        #expect(String(table.children[2].tableCell(2).characters) == "这一列全是中文")
        #expect(table.children[1].tableCell(5).characters.isEmpty)
    }

    @Test func codeIsLiteralAndListsKeepTheirHierarchy() {
        let nodes = ChatMarkdown.parse("""
        ## 标题

        1. first
           - nested
        2. second

        > quote

        ```sh
        echo '**literal** | ---'
        ```
        """)
        #expect(nodes.count == 4)
        #expect(nodes[0].kind == .header(level: 2))
        #expect(nodes[1].kind == .orderedList)
        #expect(nodes[1].children.count == 2)
        #expect(nodes[1].children[0].children.last?.kind == .unorderedList)
        #expect(nodes[2].kind == .blockQuote)
        #expect(String(nodes[3].text.characters).contains("**literal** | ---"))
    }

    @Test func escapedPipesAndIncompleteStreamingRemainReadable() {
        let table = ChatMarkdown.parse("| a | b |\n|---|---|\n| x\\|y | |")
        #expect(String(table[0].children[1].children[0].text.characters) == "x|y")
        for text in ["", "**unfinished", "| 项目 | 状态 |", "```swift\nlet x = 1", "[link](https://example.com)"] {
            let nodes = ChatMarkdown.parse(text)
            #expect(text.isEmpty || !nodes.isEmpty)
        }
    }

    // MARK: Pictures in replies

    @Test func aPictureOnItsOwnLineIsItsOwnSegment() {
        let segments = ChatMarkdown.segments("""
        做好了：

        ![贵州 3D 地形图](/home/eric/.ai-space/work/guizhou-terrain.png)
        [打开原图（1600 × 1200）](/home/eric/.ai-space/work/guizhou-terrain.png)
        """)
        #expect(segments == [
            .text("做好了：\n"),
            .image(alt: "贵州 3D 地形图", src: "/home/eric/.ai-space/work/guizhou-terrain.png"),
            .text("[打开原图（1600 × 1200）](/home/eric/.ai-space/work/guizhou-terrain.png)"),
        ])
    }

    @Test func severalPicturesOnOneLineAngleBracketsAndTitles() {
        #expect(ChatMarkdown.segments("  ![a](https://x.test/a.png) ![b](</work/my map.jpg> \"title\")") == [
            .image(alt: "a", src: "https://x.test/a.png"),
            .image(alt: "b", src: "/work/my map.jpg"),
        ])
    }

    @Test func picturesInsideTextOrCodeStayText() {
        let inline = "看这张 ![图](/work/a.png) 很好"
        #expect(ChatMarkdown.segments(inline) == [.text(inline)])
        let code = "```\n![x](/work/a.png)\n```"
        #expect(ChatMarkdown.segments(code) == [.text(code)])
        #expect(ChatMarkdown.segments("") == [])
        #expect(ChatMarkdown.segments("plain") == [.text("plain")])
    }

    @Test func imagePathsAreAbsolutePictures() {
        #expect(ChatMarkdown.isImagePath("/home/eric/a.PNG"))
        #expect(ChatMarkdown.isImagePath("/w/b.jpeg"))
        #expect(ChatMarkdown.isImagePath("/w/c.webp"))
        #expect(!ChatMarkdown.isImagePath("work/a.png"))
        #expect(!ChatMarkdown.isImagePath("/w/a.svg"))
        #expect(!ChatMarkdown.isImagePath("/w/a.png/readme"))
        #expect(!ChatMarkdown.isImagePath("/w/png"))
    }

    @Test func aPathMapsToTheSessionImageRouteOfTheAgentOrItsPeer() {
        let local = ChatImageSource(base: "/api/agents/space/assistant", sid: "s-1")
        #expect(local.target("/home/eric/.ai-space/work/guizhou-terrain.png") ==
            .space("/api/agents/space/assistant/sessions/s-1/image?path=%2Fhome%2Feric%2F.ai-space%2Fwork%2Fguizhou-terrain.png"))
        let peer = ChatImageSource(base: "/api/peers/eric/agents/space/assistant", sid: "abc")
        #expect(peer.target("/w/地形 图.png") ==
            .space("/api/peers/eric/agents/space/assistant/sessions/abc/image?path=%2Fw%2F%E5%9C%B0%E5%BD%A2%20%E5%9B%BE.png"))
        // An encoded path reads as the path it names.
        #expect(peer.target("/w/a%20b.png") == .space("/api/peers/eric/agents/space/assistant/sessions/abc/image?path=%2Fw%2Fa%20b.png"))
    }

    @Test func urlsAsWrittenAndNothingWithoutASession() {
        let source = ChatImageSource(base: "/api/agents/space/assistant", sid: nil)
        #expect(source.target("https://example.test/a.png") == .remote(URL(string: "https://example.test/a.png")!))
        #expect(source.target("/w/a.png") == nil)
        #expect(ChatImageSource(base: "/api/agents/a/b", sid: "s").target("relative/a.png") == nil)
        #expect(ChatImageSource(base: "/api/agents/a/b", sid: "s").target("/w/notes.txt") == nil)
    }

    @Test func aLinkToAPicturePathOpensThePicture() throws {
        let source = ChatImageSource(base: "/api/agents/space/assistant", sid: "s-1")
        // The link as Foundation's parser leaves it.
        let parsed = try AttributedString(markdown: "[打开原图](/home/eric/.ai-space/work/guizhou-terrain.png)")
        let link = try #require(parsed.runs.compactMap(\.link).first)
        #expect(source.target(link: link) ==
            .space("/api/agents/space/assistant/sessions/s-1/image?path=%2Fhome%2Feric%2F.ai-space%2Fwork%2Fguizhou-terrain.png"))
        #expect(source.target(link: URL(string: "https://example.test/a.png")!) == nil)
        #expect(source.target(link: URL(string: "/w/notes.txt")!) == nil)
    }

    // MARK: Names, paths and addresses

    private func drawn(_ source: String) -> AttributedString { ChatMarkdown.parse(source).reduce(into: AttributedString()) { $0 += $1.text } }

    @Test func namesAndPathsKeepTheirMarks() {
        for s in ["src/__tests__/x.ts and pkg/__init__.py", "__init__.py", "MY__VAR and OTHER__VAR", "mcp__github__create_issue",
                  "src/**/*.ts and test/**/*.ts", "**/*.ts,**/*.js", "src/*.ts and test/*.ts", #"C:\Users\dana\.codex\config.toml"#,
                  #"\\server\share\_new"#, #"C:\src\__tests__\a.ts"#, #"C:\src\**\*.ts"#] {
            let text = drawn(s)
            #expect(String(text.characters) == s)
            #expect(text.runs.allSatisfy { $0.inlinePresentationIntent == nil }, "\(s)")
        }
        #expect(String(drawn(#"C:\\Users\\.x"#).characters) == #"C:\Users\.x"#)
        // Code and addresses are as written, and marks beside words are emphasis.
        #expect(String(drawn("`src/__a__/**/x` https://e.com/__a__/b").characters) == "src/__a__/**/x https://e.com/__a__/b")
        #expect(ChatMarkdown.literal("```\nsrc/__a__/\n```\n    a/__b__/") == "```\nsrc/__a__/\n```\n    a/__b__/")
        let bold = drawn("__a__ **src/** **b**").runs.filter { $0.inlinePresentationIntent == .stronglyEmphasized }
        #expect(bold.count == 3)
    }

    @Test func aBareAddressEndsBeforeAQuoteOrADash() {
        for (source, url) in [("“https://e.com/a”和", "https://e.com/a"), ("https://e.com/b——然后", "https://e.com/b"), ("见 https://e.com/c。好", "https://e.com/c")] {
            let text = drawn(source)
            #expect(String(text.characters) == source)
            #expect(text.runs.compactMap(\.link).map(\.absoluteString) == [url])
        }
        #expect(drawn("[https://e.com/“a”](https://e.com/x)").runs.compactMap(\.link).map(\.absoluteString) == ["https://e.com/x"])
    }

    @Test func shortDelimiterRowsAndCodeInLists() {
        guard case .table(let columns)? = ChatMarkdown.parse("|a|b|\n|-|-:|\n|1|2|").first?.kind else { Issue.record("expected a table"); return }
        #expect(columns.map(\.alignment) == [.left, .right])
        let list = ChatMarkdown.parse("1. ```sh\n   if x\n     y\n   ```\n2. b")
        #expect(list.first?.children.first?.children.first.map { String($0.text.characters) } == "if x\n  y\n")
    }

    @Test func aOneLineFenceOpensNoCodeBlock() {
        #expect(ChatMarkdown.segments("```npm i```\n![a](/w/a.png)") == [.text("```npm i```"), .image(alt: "a", src: "/w/a.png")])
    }

    @Test func aPictureOnAWindowsMachineIsFetched() throws {
        let source = ChatImageSource(base: "/api/agents/a/b", sid: "s")
        let route = ChatImageTarget.space(#"/api/agents/a/b/sessions/s/image?path=C%3A%5CUsers%5C.x%5Ca.png"#)
        #expect(ChatMarkdown.segments(#"![a](C:\Users\.x\a.png)"#) == [.image(alt: "a", src: #"C:\Users\.x\a.png"#)])
        #expect(source.target(#"C:\Users\.x\a.png"#) == route)
        #expect(source.target(link: try #require(drawn(#"[a](C:\Users\.x\a.png)"#).link)) == route)
        #expect(source.target(link: URL(string: "mailto:a.png")!) == nil)
    }
}
