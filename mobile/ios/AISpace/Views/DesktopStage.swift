import SwiftUI
import UIKit

/// The picture of a desktop session and the input on it (docs/desktop.md#the-viewer, on a phone).
///
/// - The decoder's layers sit in a canvas inside a scroll view: pinch zooms, and a two-finger drag
///   pans the picture while it is zoomed beyond the stage.
/// - Touch mode: a tap clicks where the finger is (a second tap near the first lands on its spot, so
///   it is a double click), a long press is a right click, a drag drags with the left button, and a
///   two-finger drag on a picture at rest scrolls.
/// - Trackpad mode: a drawn cursor moves by how far the finger travels; a tap clicks at the cursor,
///   a two-finger tap right-clicks, a long press then a drag drags, a two-finger drag scrolls. The
///   stage follows the cursor while zoomed.
/// - Keys: the keyboard button raises the soft keyboard, whose typing goes through `DesktopTyping`,
///   with the key row above it; a hardware keyboard's keys go as their DOM codes at any time.
struct DesktopStage: UIViewRepresentable {
    @ObservedObject var store: DesktopStore
    let decoder: DesktopDecoder
    let prefs: DesktopPrefs
    let hostPlatform: String?

    func makeUIView(context: Context) -> DesktopStageView {
        DesktopStageView(store: store, decoder: decoder)
    }

    func updateUIView(_ view: DesktopStageView, context: Context) {
        view.hostPlatform = hostPlatform
        view.metaAsCtrl = DesktopRules.offersMetaAsCtrl(hostPlatform) && prefs.metaAsCtrl
        view.setScale(prefs.scale)
        view.setMode(prefs.pointer)
        view.setKeyboard(store.keyboardUp)
        view.keyRow.showArmed(store.modifiers)
    }

    static func dismantleUIView(_ view: DesktopStageView, coordinator: ()) {
        view.releaseKeys()
        view.detach()
    }
}

final class DesktopStageView: UIView, UIScrollViewDelegate, UIGestureRecognizerDelegate {
    let store: DesktopStore
    let decoder: DesktopDecoder
    var hostPlatform: String? {
        didSet { if hostPlatform != oldValue { keyRow.metaLabel = hostPlatform == "darwin" ? "⌘" : "Super" } }
    }
    var metaAsCtrl = false
    let keyRow = DesktopKeyRow()

    private let scroll = UIScrollView()
    private let canvas = UIView()
    private let cursor = UIImageView(image: UIImage(systemName: "cursorarrow", withConfiguration: UIImage.SymbolConfiguration(pointSize: 20, weight: .regular)))
    private let keyInput = DesktopKeyInput()
    private var scale = DesktopScale.fit
    private var mode = DesktopPointerMode.touch
    private var picture = CGSize.zero
    private var laidOutFor: (CGSize, CGSize, DesktopScale)?
    private var cursorAt = DesktopCursor()
    private var snap = DesktopTapSnap()
    private var dragging = false
    private var lastMove: TimeInterval = 0
    private var heldKeys = Set<String>()
    private var wheelPan: UIPanGestureRecognizer!

    init(store: DesktopStore, decoder: DesktopDecoder) {
        self.store = store
        self.decoder = decoder
        super.init(frame: .zero)
        backgroundColor = .black
        scroll.delegate = self
        scroll.minimumZoomScale = 1
        scroll.maximumZoomScale = 6
        scroll.bouncesZoom = true
        scroll.showsVerticalScrollIndicator = false
        scroll.showsHorizontalScrollIndicator = false
        scroll.contentInsetAdjustmentBehavior = .never
        scroll.panGestureRecognizer.minimumNumberOfTouches = 2
        scroll.delaysContentTouches = false
        addSubview(scroll)
        scroll.addSubview(canvas)
        canvas.layer.addSublayer(decoder.videoLayer)
        canvas.layer.addSublayer(decoder.pictureLayer)
        cursor.tintColor = .white
        cursor.layer.shadowColor = UIColor.black.cgColor
        cursor.layer.shadowOpacity = 0.8
        cursor.layer.shadowRadius = 1.5
        cursor.layer.shadowOffset = .zero
        cursor.isHidden = true
        cursor.isUserInteractionEnabled = false
        addSubview(cursor)
        addSubview(keyInput)
        keyInput.store = store
        keyInput.hardware = { [weak self] presses, down in self?.hardware(presses, down: down) ?? presses }
        keyInput.onResign = { [weak self] in
            guard let self, self.store.keyboardUp else { return }
            self.store.keyboardUp = false
        }
        keyInput.inputAccessoryView = keyRow
        keyRow.onModifier = { [weak store] m in store?.toggle(m) }
        keyRow.onKey = { [weak store] code in store?.press(code) }
        keyRow.onCombo = { [weak store] codes in store?.combo(codes) }
        keyRow.onHide = { [weak store] in store?.keyboardUp = false }
        decoder.onSize = { [weak self] size in
            self?.picture = size
            self?.setNeedsLayout()
        }
        picture = decoder.size
        gestures()
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("not in a nib") }

    func detach() {
        decoder.onSize = { _ in }
    }

    // MARK: Layout

    func setScale(_ s: DesktopScale) {
        guard s != scale else { return }
        scale = s
        setNeedsLayout()
    }

    func setMode(_ m: DesktopPointerMode) {
        guard m != mode else { return }
        mode = m
        cursor.isHidden = m != .trackpad
        updateTwoFinger()
        placeCursor()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        scroll.frame = bounds
        let key = (bounds.size, picture, scale)
        if laidOutFor.map({ $0.0 != key.0 || $0.1 != key.1 || $0.2 != key.2 }) ?? true {
            laidOutFor = key
            let base = DesktopRules.pictureSize(stage: (Double(bounds.width), Double(bounds.height)),
                                                picture: (Double(picture.width), Double(picture.height)), scale: scale)
            scroll.zoomScale = 1
            canvas.frame = CGRect(x: 0, y: 0, width: base.w, height: base.h)
            scroll.contentSize = canvas.frame.size
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            decoder.videoLayer.frame = canvas.bounds
            decoder.pictureLayer.frame = canvas.bounds
            CATransaction.commit()
        }
        center()
        placeCursor()
        updateTwoFinger()
    }

    private func center() {
        let w = scroll.contentSize.width, h = scroll.contentSize.height
        scroll.contentInset = UIEdgeInsets(top: max(0, (bounds.height - h) / 2), left: max(0, (bounds.width - w) / 2), bottom: 0, right: 0)
    }

    func viewForZooming(in scrollView: UIScrollView) -> UIView? { canvas }

    func scrollViewDidZoom(_ scrollView: UIScrollView) {
        center()
        placeCursor()
        updateTwoFinger()
    }

    func scrollViewDidScroll(_ scrollView: UIScrollView) { placeCursor() }

    /// Whether the picture reaches past the stage, so a two-finger drag has somewhere to pan it.
    private var zoomed: Bool { scroll.contentSize.width > bounds.width + 1 || scroll.contentSize.height > bounds.height + 1 }

    private func updateTwoFinger() {
        let scrolls = DesktopPointer.twoFingerScrolls(mode: mode, zoomed: zoomed)
        wheelPan?.isEnabled = scrolls
        scroll.panGestureRecognizer.isEnabled = !scrolls
    }

    // MARK: Gestures

    private func gestures() {
        let tap = UITapGestureRecognizer(target: self, action: #selector(tapped(_:)))
        let twoTap = UITapGestureRecognizer(target: self, action: #selector(twoFingerTapped(_:)))
        twoTap.numberOfTouchesRequired = 2
        let long = UILongPressGestureRecognizer(target: self, action: #selector(longPressed(_:)))
        long.minimumPressDuration = 0.45
        long.allowableMovement = 12
        let drag = UIPanGestureRecognizer(target: self, action: #selector(dragged(_:)))
        drag.minimumNumberOfTouches = 1
        drag.maximumNumberOfTouches = 1
        let wheel = UIPanGestureRecognizer(target: self, action: #selector(wheeled(_:)))
        wheel.minimumNumberOfTouches = 2
        wheel.maximumNumberOfTouches = 2
        wheelPan = wheel
        for g in [tap, twoTap, long, drag, wheel] as [UIGestureRecognizer] {
            g.delegate = self
            scroll.addGestureRecognizer(g)
        }
        // A trackpad's long press then drag is its own drag, not the one-finger pan.
        drag.require(toFail: long)
        tap.require(toFail: long)
    }

    func gestureRecognizer(_ g: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool {
        // The wheel and the pinch are both two fingers; the pinch wins once it has begun.
        false
    }

    /// A point of the scroll view as fractions of the picture.
    private func fraction(_ g: UIGestureRecognizer) -> (x: Double, y: Double) {
        let p = g.location(in: canvas)
        let b = canvas.bounds
        guard b.width > 0, b.height > 0 else { return (0.5, 0.5) }
        return (DesktopPointer.clamp(Double(p.x / b.width)), DesktopPointer.clamp(Double(p.y / b.height)))
    }

    private var shownSize: (w: Double, h: Double) {
        (Double(canvas.frame.width), Double(canvas.frame.height))
    }

    @objc private func tapped(_ g: UITapGestureRecognizer) {
        guard g.state == .ended else { return }
        focusStage()
        if mode == .trackpad {
            store.send(DesktopPointer.click(x: cursorAt.x, y: cursorAt.y))
        } else {
            let f = fraction(g), p = g.location(in: self)
            let at = snap.place(x: f.x, y: f.y, px: Double(p.x), py: Double(p.y), at: ProcessInfo.processInfo.systemUptime)
            store.send(DesktopPointer.click(x: at.x, y: at.y))
        }
    }

    @objc private func twoFingerTapped(_ g: UITapGestureRecognizer) {
        guard g.state == .ended else { return }
        let at = mode == .trackpad ? (cursorAt.x, cursorAt.y) : fraction(g)
        store.send(DesktopPointer.click(x: at.0, y: at.1, button: DesktopPointer.right))
    }

    @objc private func longPressed(_ g: UILongPressGestureRecognizer) {
        if mode == .touch {
            guard g.state == .began else { return }
            UIImpactFeedbackGenerator(style: .medium).impactOccurred()
            let f = fraction(g)
            store.send(DesktopPointer.click(x: f.x, y: f.y, button: DesktopPointer.right))
            return
        }
        // Trackpad: press, then the finger drags with the button down.
        switch g.state {
        case .began:
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            dragging = true
            lastPoint = g.location(in: self)
            store.send(.pointer(x: cursorAt.x, y: cursorAt.y, buttons: DesktopPointer.left))
        case .changed:
            let p = g.location(in: self)
            moveCursor(dx: p.x - lastPoint.x, dy: p.y - lastPoint.y, buttons: DesktopPointer.left)
            lastPoint = p
        default:
            dragging = false
            store.send(.pointer(x: cursorAt.x, y: cursorAt.y, buttons: 0))
        }
    }

    private var lastPoint = CGPoint.zero

    @objc private func dragged(_ g: UIPanGestureRecognizer) {
        if mode == .trackpad {
            let t = g.translation(in: self)
            g.setTranslation(.zero, in: self)
            if g.state == .changed { moveCursor(dx: t.x, dy: t.y, buttons: 0) }
            return
        }
        let f = fraction(g)
        switch g.state {
        case .began:
            // Where the finger first touched, before the pan's slop.
            let t = g.translation(in: canvas)
            let start = g.location(in: canvas)
            let b = canvas.bounds
            let sx = b.width > 0 ? DesktopPointer.clamp(Double((start.x - t.x) / b.width)) : f.x
            let sy = b.height > 0 ? DesktopPointer.clamp(Double((start.y - t.y) / b.height)) : f.y
            store.send([.pointer(x: sx, y: sy, buttons: 0), .pointer(x: sx, y: sy, buttons: DesktopPointer.left), .pointer(x: f.x, y: f.y, buttons: DesktopPointer.left)])
        case .changed:
            throttled { self.store.send(.pointer(x: f.x, y: f.y, buttons: DesktopPointer.left)) }
        default:
            store.send(.pointer(x: f.x, y: f.y, buttons: 0))
        }
    }

    @objc private func wheeled(_ g: UIPanGestureRecognizer) {
        guard g.state == .changed else { return }
        let t = g.translation(in: self)
        g.setTranslation(.zero, in: self)
        store.send(DesktopPointer.wheel(dx: Double(t.x), dy: Double(t.y)))
    }

    /// At most one move per 60th of a second, as the panel sends one per animation frame.
    private func throttled(_ send: () -> Void) {
        let now = ProcessInfo.processInfo.systemUptime
        guard now - lastMove >= 1.0 / 60 else { return }
        lastMove = now
        send()
    }

    private func moveCursor(dx: CGFloat, dy: CGFloat, buttons: Int) {
        cursorAt.move(dx: Double(dx), dy: Double(dy), size: shownSize)
        placeCursor()
        follow()
        throttled { store.send(.pointer(x: cursorAt.x, y: cursorAt.y, buttons: buttons)) }
    }

    /// The cursor's tip on the picture, in this view.
    private func placeCursor() {
        guard mode == .trackpad else { return }
        let p = canvas.convert(CGPoint(x: canvas.bounds.width * cursorAt.x, y: canvas.bounds.height * cursorAt.y), to: self)
        let s = cursor.bounds.size
        // The arrow's tip is near its image's top left.
        cursor.center = CGPoint(x: p.x + s.width * 0.3, y: p.y + s.height * 0.4)
    }

    /// While zoomed, the stage scrolls to keep the cursor in view.
    private func follow() {
        let p = canvas.convert(CGPoint(x: canvas.bounds.width * cursorAt.x, y: canvas.bounds.height * cursorAt.y), to: scroll)
        let visible = CGRect(origin: scroll.contentOffset, size: scroll.bounds.size).insetBy(dx: 40, dy: 40)
        guard !visible.contains(p) else { return }
        var o = scroll.contentOffset
        if p.x < visible.minX { o.x -= visible.minX - p.x } else if p.x > visible.maxX { o.x += p.x - visible.maxX }
        if p.y < visible.minY { o.y -= visible.minY - p.y } else if p.y > visible.maxY { o.y += p.y - visible.maxY }
        let maxX = max(-scroll.contentInset.left, scroll.contentSize.width - scroll.bounds.width)
        let maxY = max(-scroll.contentInset.top, scroll.contentSize.height - scroll.bounds.height)
        o.x = min(max(o.x, -scroll.contentInset.left), maxX)
        o.y = min(max(o.y, -scroll.contentInset.top), maxY)
        scroll.setContentOffset(o, animated: false)
    }

    // MARK: Keys

    func setKeyboard(_ up: Bool) {
        if up {
            if !keyInput.isFirstResponder { keyInput.becomeFirstResponder() }
        } else if keyInput.isFirstResponder {
            _ = keyInput.resignFirstResponder()
            focusStage()
        } else if window != nil, !isFirstResponder, !keyInput.isFirstResponder {
            // A hardware keyboard's keys reach the stage without raising the soft keyboard.
            DispatchQueue.main.async { [weak self] in self?.focusStage() }
        }
    }

    private func focusStage() {
        guard !keyInput.isFirstResponder, !isFirstResponder else { return }
        becomeFirstResponder()
    }

    override var canBecomeFirstResponder: Bool { true }

    override func pressesBegan(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        let rest = hardware(presses, down: true)
        if !rest.isEmpty { super.pressesBegan(rest, with: event) }
    }

    override func pressesEnded(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        let rest = hardware(presses, down: false)
        if !rest.isEmpty { super.pressesEnded(rest, with: event) }
    }

    override func pressesCancelled(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        let rest = hardware(presses, down: false)
        if !rest.isEmpty { super.pressesCancelled(rest, with: event) }
    }

    /// A hardware keyboard's keys as DOM codes; the presses it does not know are returned.
    func hardware(_ presses: Set<UIPress>, down: Bool) -> Set<UIPress> {
        var rest = Set<UIPress>()
        for press in presses {
            guard let key = press.key, let raw = DesktopKeys.code(hidUsage: key.keyCode.rawValue) else {
                rest.insert(press)
                continue
            }
            let code = DesktopKeys.mapMeta(raw, metaAsCtrl: metaAsCtrl)
            let chars = key.characters
            if down { heldKeys.insert(code) } else { heldKeys.remove(code) }
            store.send(.key(code: code, key: chars.count == 1 ? chars : "", down: down))
        }
        return rest
    }

    /// Nothing stays pressed on the machine when the stage goes.
    func releaseKeys() {
        for code in heldKeys { store.send(.key(code: code, key: "", down: false)) }
        heldKeys = []
    }

    override func resignFirstResponder() -> Bool {
        releaseKeys()
        return super.resignFirstResponder()
    }
}

/// The soft keyboard's target: invisible, it takes what is typed and hands it to the store. It is
/// a text input so an input method (Pinyin, Kana) can compose here: the marked text stays on the
/// phone while it is composed, and its result reaches the machine once, as text (DesktopComposer).
/// The document it shows the input method is the marked text alone.
final class DesktopKeyInput: UIView, UITextInput {
    weak var store: DesktopStore?
    var hardware: (Set<UIPress>, Bool) -> Set<UIPress> = { p, _ in p }
    var onResign: () -> Void = {}
    private var accessory: UIView?
    private var composer = DesktopComposer()
    /// The selection inside the marked text, in UTF-16 units.
    private var selection = NSRange(location: 0, length: 0)

    override var inputAccessoryView: UIView? {
        get { accessory }
        set { accessory = newValue }
    }

    override var canBecomeFirstResponder: Bool { true }

    override func resignFirstResponder() -> Bool {
        let done = super.resignFirstResponder()
        if done {
            // A composition left open when the keyboard goes is accepted as it stands.
            deliver(composer.unmark())
            onResign()
        }
        return done
    }

    // The keyboard types what is pressed: no corrections, capitals or smart punctuation of its own.
    var autocorrectionType: UITextAutocorrectionType = .no
    var autocapitalizationType: UITextAutocapitalizationType = .none
    var spellCheckingType: UITextSpellCheckingType = .no
    var smartQuotesType: UITextSmartQuotesType = .no
    var smartDashesType: UITextSmartDashesType = .no
    var smartInsertDeleteType: UITextSmartInsertDeleteType = .no
    var keyboardType: UIKeyboardType = .default
    var returnKeyType: UIReturnKeyType = .default
    var inlinePredictionType: UITextInlinePredictionType = .no

    /// Always: Backspace reaches the machine even with nothing typed here.
    var hasText: Bool { true }

    func insertText(_ text: String) {
        let wasComposing = composer.isComposing
        inputDelegate?.textWillChange(self)
        let out = composer.insert(text)
        selection = NSRange(location: 0, length: 0)
        inputDelegate?.textDidChange(self)
        deliver(out)
        if wasComposing { inputDelegate?.selectionDidChange(self) }
    }

    func deleteBackward() {
        inputDelegate?.textWillChange(self)
        let out = composer.deleteBackward()
        selection = NSRange(location: (composer.marked ?? "").utf16.count, length: 0)
        inputDelegate?.textDidChange(self)
        deliver(out)
    }

    private func deliver(_ out: [DesktopComposer.Out]) {
        for o in out {
            switch o {
            case .commit(let text): store?.commit(text)
            case .typed(let text): store?.typed(text)
            case .backspace: store?.press("Backspace")
            }
        }
    }

    override func pressesBegan(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        // A hardware keyboard composing with an input method keeps its keys to itself.
        if composer.isComposing { return super.pressesBegan(presses, with: event) }
        let rest = hardware(presses, true)
        if !rest.isEmpty { super.pressesBegan(rest, with: event) }
    }

    override func pressesEnded(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        let rest = hardware(presses, false)
        if !rest.isEmpty { super.pressesEnded(rest, with: event) }
    }

    /// A press the system took away (an app switch, a system shortcut) is a key let go.
    override func pressesCancelled(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        let rest = hardware(presses, false)
        if !rest.isEmpty { super.pressesCancelled(rest, with: event) }
    }

    // MARK: Marked text

    private var document: String { composer.marked ?? "" }
    private var length: Int { document.utf16.count }

    func setMarkedText(_ markedText: String?, selectedRange: NSRange) {
        inputDelegate?.textWillChange(self)
        composer.setMarked(markedText)
        let n = length
        selection = NSRange(location: min(max(0, selectedRange.location), n), length: min(max(0, selectedRange.length), n - min(max(0, selectedRange.location), n)))
        inputDelegate?.textDidChange(self)
    }

    func unmarkText() {
        inputDelegate?.textWillChange(self)
        let out = composer.unmark()
        selection = NSRange(location: 0, length: 0)
        inputDelegate?.textDidChange(self)
        deliver(out)
    }

    var markedTextRange: UITextRange? {
        composer.isComposing ? DesktopTextRange(0, length) : nil
    }

    var markedTextStyle: [NSAttributedString.Key: Any]?

    var selectedTextRange: UITextRange? {
        get { DesktopTextRange(selection.location, selection.location + selection.length) }
        set {
            guard let r = newValue as? DesktopTextRange else { return }
            selection = NSRange(location: r.lo, length: r.hi - r.lo)
        }
    }

    func text(in range: UITextRange) -> String? {
        guard let r = range as? DesktopTextRange else { return nil }
        let s = document as NSString
        let lo = min(r.lo, s.length), hi = min(r.hi, s.length)
        return s.substring(with: NSRange(location: lo, length: max(0, hi - lo)))
    }

    func replace(_ range: UITextRange, withText text: String) {
        // Only the marked text lives here; a replacement of it is the composition's result.
        if composer.isComposing { insertText(text) } else if !text.isEmpty { insertText(text) }
    }

    var beginningOfDocument: UITextPosition { DesktopTextPosition(0) }
    var endOfDocument: UITextPosition { DesktopTextPosition(length) }

    func textRange(from fromPosition: UITextPosition, to toPosition: UITextPosition) -> UITextRange? {
        guard let a = fromPosition as? DesktopTextPosition, let b = toPosition as? DesktopTextPosition else { return nil }
        return DesktopTextRange(min(a.offset, b.offset), max(a.offset, b.offset))
    }

    func position(from position: UITextPosition, offset: Int) -> UITextPosition? {
        guard let p = position as? DesktopTextPosition else { return nil }
        let o = p.offset + offset
        return o < 0 || o > length ? nil : DesktopTextPosition(o)
    }

    func position(from position: UITextPosition, in direction: UITextLayoutDirection, offset: Int) -> UITextPosition? {
        switch direction {
        case .left, .up: return self.position(from: position, offset: -offset)
        default: return self.position(from: position, offset: offset)
        }
    }

    func compare(_ position: UITextPosition, to other: UITextPosition) -> ComparisonResult {
        let a = (position as? DesktopTextPosition)?.offset ?? 0, b = (other as? DesktopTextPosition)?.offset ?? 0
        return a < b ? .orderedAscending : a > b ? .orderedDescending : .orderedSame
    }

    func offset(from: UITextPosition, to toPosition: UITextPosition) -> Int {
        ((toPosition as? DesktopTextPosition)?.offset ?? 0) - ((from as? DesktopTextPosition)?.offset ?? 0)
    }

    weak var inputDelegate: UITextInputDelegate?
    lazy var tokenizer: UITextInputTokenizer = UITextInputStringTokenizer(textInput: self)

    func position(within range: UITextRange, farthestIn direction: UITextLayoutDirection) -> UITextPosition? {
        guard let r = range as? DesktopTextRange else { return nil }
        return DesktopTextPosition(direction == .left || direction == .up ? r.lo : r.hi)
    }

    func characterRange(byExtending position: UITextPosition, in direction: UITextLayoutDirection) -> UITextRange? {
        guard let p = position as? DesktopTextPosition else { return nil }
        return direction == .left || direction == .up ? DesktopTextRange(0, p.offset) : DesktopTextRange(p.offset, length)
    }

    func baseWritingDirection(for position: UITextPosition, in direction: UITextStorageDirection) -> NSWritingDirection { .leftToRight }
    func setBaseWritingDirection(_ writingDirection: NSWritingDirection, for range: UITextRange) {}
    /// The candidates sit at the bottom of the stage, where the input would be.
    func firstRect(for range: UITextRange) -> CGRect { CGRect(x: bounds.midX, y: bounds.maxY, width: 1, height: 1) }
    func caretRect(for position: UITextPosition) -> CGRect { CGRect(x: bounds.midX, y: bounds.maxY, width: 1, height: 1) }
    func selectionRects(for range: UITextRange) -> [UITextSelectionRect] { [] }
    func closestPosition(to point: CGPoint) -> UITextPosition? { DesktopTextPosition(length) }
    func closestPosition(to point: CGPoint, within range: UITextRange) -> UITextPosition? { (range as? DesktopTextRange).map { DesktopTextPosition($0.hi) } }
    func characterRange(at point: CGPoint) -> UITextRange? { nil }
}

final class DesktopTextPosition: UITextPosition {
    let offset: Int
    init(_ offset: Int) { self.offset = offset }
}

final class DesktopTextRange: UITextRange {
    let lo: Int, hi: Int
    init(_ lo: Int, _ hi: Int) { self.lo = lo; self.hi = hi }
    override var start: UITextPosition { DesktopTextPosition(lo) }
    override var end: UITextPosition { DesktopTextPosition(hi) }
    override var isEmpty: Bool { lo == hi }
}

/// The keys above the soft keyboard for a remote screen: Esc, Tab, sticky Ctrl, Alt, Shift and
/// ⌘ (Super on another system), the arrows and the editing keys, and the combinations a phone
/// keyboard has no keys for; the keyboard's own hide key on the right.
final class DesktopKeyRow: UIInputView, UIInputViewAudioFeedback {
    var onModifier: (DesktopKeys.Modifier) -> Void = { _ in }
    var onKey: (String) -> Void = { _ in }
    var onCombo: ([String]) -> Void = { _ in }
    var onHide: () -> Void = {}
    var metaLabel = "Super" { didSet { modifierButtons[.meta]?.configuration?.title = metaLabel } }

    private var modifierButtons: [DesktopKeys.Modifier: UIButton] = [:]
    private let height: CGFloat = 44

    /// The keys, in the order a remote desktop needs them most.
    static let keys: [(label: String, code: String)] = [
        ("←", "ArrowLeft"), ("↑", "ArrowUp"), ("↓", "ArrowDown"), ("→", "ArrowRight"),
        ("Home", "Home"), ("End", "End"), ("PgUp", "PageUp"), ("PgDn", "PageDown"), ("Del", "Delete"),
        ("F1", "F1"), ("F2", "F2"), ("F3", "F3"), ("F4", "F4"), ("F5", "F5"), ("F6", "F6"),
        ("F7", "F7"), ("F8", "F8"), ("F9", "F9"), ("F10", "F10"), ("F11", "F11"), ("F12", "F12"),
    ]

    init() {
        super.init(frame: CGRect(x: 0, y: 0, width: 320, height: 44), inputViewStyle: .keyboard)
        allowsSelfSizing = true
        autoresizingMask = .flexibleWidth
        // It sits over the black picture: dark, whatever the app's appearance.
        overrideUserInterfaceStyle = .dark
        let scroll = UIScrollView()
        scroll.showsHorizontalScrollIndicator = false
        scroll.alwaysBounceHorizontal = true
        scroll.delaysContentTouches = false
        var buttons: [UIView] = [
            cap("Esc", label: String(localized: "Escape")) { [weak self] in self?.onKey("Escape") },
            cap("Tab", label: "Tab") { [weak self] in self?.onKey("Tab") },
        ]
        for (m, title) in [(DesktopKeys.Modifier.ctrl, "Ctrl"), (.alt, "Alt"), (.shift, "Shift"), (.meta, metaLabel)] {
            let b = cap(title, label: title) { [weak self] in self?.onModifier(m) }
            b.accessibilityHint = String(localized: "Applies to the next key")
            modifierButtons[m] = b
            buttons.append(b)
        }
        buttons += Self.keys.map { k in cap(k.label, label: k.label) { [weak self] in self?.onKey(k.code) } }
        buttons += DesktopKeys.combos.filter { $0.id != "esc" && $0.id != "super" }.map { c in
            cap(c.title, label: c.title) { [weak self] in self?.onCombo(c.codes) }
        }
        let stack = UIStackView(arrangedSubviews: buttons)
        stack.axis = .horizontal
        stack.alignment = .center
        stack.spacing = 5
        let hide = UIButton(configuration: Self.style(nil, symbol: "keyboard.chevron.compact.down"), primaryAction: UIAction { [weak self] _ in self?.onHide() })
        hide.accessibilityLabel = String(localized: "Hide keyboard")
        scroll.addSubview(stack)
        addSubview(scroll)
        addSubview(hide)
        for v in [scroll, stack, hide] as [UIView] { v.translatesAutoresizingMaskIntoConstraints = false }
        let edges = safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            scroll.leadingAnchor.constraint(equalTo: edges.leadingAnchor, constant: 4),
            scroll.topAnchor.constraint(equalTo: topAnchor),
            scroll.bottomAnchor.constraint(equalTo: bottomAnchor),
            scroll.trailingAnchor.constraint(equalTo: hide.leadingAnchor, constant: -5),
            hide.trailingAnchor.constraint(equalTo: edges.trailingAnchor, constant: -4),
            hide.centerYAnchor.constraint(equalTo: centerYAnchor),
            stack.leadingAnchor.constraint(equalTo: scroll.contentLayoutGuide.leadingAnchor),
            stack.trailingAnchor.constraint(equalTo: scroll.contentLayoutGuide.trailingAnchor),
            stack.topAnchor.constraint(equalTo: scroll.contentLayoutGuide.topAnchor),
            stack.bottomAnchor.constraint(equalTo: scroll.contentLayoutGuide.bottomAnchor),
            stack.heightAnchor.constraint(equalTo: scroll.frameLayoutGuide.heightAnchor),
        ])
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("not in a nib") }

    override var intrinsicContentSize: CGSize { CGSize(width: UIView.noIntrinsicMetric, height: height) }

    var enableInputClicksWhenVisible: Bool { true }

    /// Shows the sticky modifiers that are armed.
    func showArmed(_ armed: [DesktopKeys.Modifier]) {
        for (m, b) in modifierButtons {
            let on = armed.contains(m)
            guard b.isSelected != on else { continue }
            b.isSelected = on
            b.configuration = Self.style(b.configuration?.title, selected: on)
        }
    }

    private func cap(_ title: String, label: String, action: @escaping () -> Void) -> UIButton {
        let b = UIButton(configuration: Self.style(title), primaryAction: UIAction { _ in
            UIDevice.current.playInputClick()
            action()
        })
        b.accessibilityLabel = label
        b.heightAnchor.constraint(equalToConstant: 34).isActive = true
        b.widthAnchor.constraint(greaterThanOrEqualToConstant: 40).isActive = true
        // The row scrolls: a key keeps its label on one line rather than shrinking.
        b.setContentCompressionResistancePriority(.required, for: .horizontal)
        return b
    }

    private static func style(_ title: String?, symbol: String? = nil, selected: Bool = false) -> UIButton.Configuration {
        var c = selected ? UIButton.Configuration.filled() : UIButton.Configuration.gray()
        c.title = title
        if let symbol { c.image = UIImage(systemName: symbol) }
        c.cornerStyle = .medium
        c.titleLineBreakMode = .byClipping
        if !selected {
            c.baseForegroundColor = .white
            c.baseBackgroundColor = UIColor(white: 1, alpha: 0.16)
        }
        c.contentInsets = NSDirectionalEdgeInsets(top: 4, leading: 9, bottom: 4, trailing: 9)
        c.titleTextAttributesTransformer = UIConfigurationTextAttributesTransformer { a in
            var a = a
            a.font = .systemFont(ofSize: 15, weight: .medium)
            return a
        }
        return c
    }
}
