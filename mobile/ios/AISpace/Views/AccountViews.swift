import SwiftUI

/// Settings › Account for a Space that signs people in itself (src/web/Auth.tsx `AccountSettings`):
/// change the password and sign out other sessions. Nothing shows under another auth mode.
struct AccountCards: View {
    @StateObject private var store: AccountStore

    init(api: SpaceAPI) {
        _store = StateObject(wrappedValue: AccountStore(api: api))
    }

    var body: some View {
        Group {
            if store.auth?.offersAccount == true {
                SettingsCard {
                    CardHead("Account")
                    Button { withAnimation(.easeOut(duration: 0.15)) { store.changing ? store.closeForm() : (store.changing = true) } } label: {
                        HStack {
                            Text("Change password")
                            Spacer()
                            Image(systemName: "chevron.right").font(.caption.weight(.semibold)).foregroundStyle(.tertiary)
                                .rotationEffect(.degrees(store.changing ? 90 : 0))
                        }
                    }
                    .buttonStyle(SettingsRowStyle())
                    if store.changing { form }
                    if let m = store.message {
                        Text(verbatim: m).font(.footnote).foregroundStyle(.secondary).settingsRow(vertical: 6)
                    }
                    CardDivider()
                    Text("Signed-in sessions: \(store.sessions.count)").font(.caption).foregroundStyle(.secondary).settingsRow(vertical: 6)
                    ForEach(store.sessions) { s in
                        HStack(spacing: 8) {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(verbatim: s.client).font(.subheadline).lineLimit(2)
                                Text(verbatim: s.note()).font(.caption).foregroundStyle(.secondary)
                            }
                            Spacer(minLength: 8)
                            if s.current != true {
                                if store.revoking == s.id {
                                    ProgressView().controlSize(.small)
                                } else {
                                    Button("Sign out this device") { Task { await store.revoke(s) } }
                                        .buttonStyle(.bordered).controlSize(.small).font(.caption)
                                        .disabled(store.revoking != nil)
                                }
                            }
                        }
                        .settingsRow(vertical: 8)
                    }
                }
            }
        }
        .task { await store.refresh() }
    }

    private var form: some View {
        VStack(alignment: .leading, spacing: 8) {
            SecureField(String(localized: "Current password"), text: $store.current)
                .textContentType(.password)
                .padding(8).background(Theme.glass, in: RoundedRectangle(cornerRadius: Theme.radiusSmall))
            SecureField(String(localized: "New password (at least 8 characters)"), text: $store.next)
                .textContentType(.newPassword)
                .padding(8).background(Theme.glass, in: RoundedRectangle(cornerRadius: Theme.radiusSmall))
            Text("Every other signed-in device is signed out; this one stays signed in.").font(.caption).foregroundStyle(.secondary)
            HStack {
                Spacer()
                Button("Cancel") { store.closeForm() }.buttonStyle(.bordered).controlSize(.small)
                Button("Save") { Task { await store.changePassword() } }
                    .buttonStyle(.borderedProminent).controlSize(.small)
                    .disabled(!store.canSave)
            }
        }
        .font(.subheadline)
        .settingsRow(vertical: 8)
    }
}
