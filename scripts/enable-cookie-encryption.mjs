// Packaged builds get this fuse from "electronFuses" in package.json. Running
// from source uses the stock Electron binary, which would otherwise save login
// cookies in plain text.
import electronPath from 'electron';
import { flipFuses, FuseState, FuseV1Options, FuseVersion, getCurrentFuseWire } from '@electron/fuses';

const MAX_ATTEMPTS = 10;

const enableCookieEncryption = async () => {
  const fuses = await getCurrentFuseWire(electronPath);
  if (fuses[FuseV1Options.EnableCookieEncryption] === FuseState.ENABLE) return;

  await flipFuses(electronPath, {
    version: FuseVersion.V1,
    resetAdHocDarwinSignature: process.platform === 'darwin',
    [FuseV1Options.EnableCookieEncryption]: true,
  });
};

for (let attempt = 1; ; attempt++) {
  try {
    await enableCookieEncryption();
    break;
  } catch (error) {
    // Windows keeps the binary locked briefly after a download or app exit.
    if (error.code !== 'EBUSY' || attempt === MAX_ATTEMPTS) {
      console.error('Could not turn on cookie encryption. Close AI Gate and try again.');
      throw error;
    }
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
}
