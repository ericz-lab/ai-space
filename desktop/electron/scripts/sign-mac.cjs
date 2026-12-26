// electron-builder's `mac.sign` when SELF_SIGN_SHA1 names a self-signed certificate (package.ts macSigning):
// the same signing, inside out and with the same entitlements, with that certificate. It is named by its
// SHA-1 and its keychain and never looked up: `security find-identity -v` lists trusted ones only, and
// nothing here should have to trust it. No timestamp: Apple's service has nothing to add to it.
const { signAsync } = require(require.resolve("@electron/osx-sign", { paths: [require.resolve("app-builder-lib/package.json")] }));

module.exports = (opts) => {
  const { SELF_SIGN_SHA1: identity, SELF_SIGN_KEYCHAIN: keychain } = process.env;
  return signAsync({
    ...opts,
    identity,
    identityValidation: false,
    ...(keychain ? { keychain } : {}),
    optionsForFile: (file) => ({ ...opts.optionsForFile?.(file), timestamp: "none" }),
  });
};
