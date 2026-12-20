import { describe, expect, it } from "vitest";
import { createDeviceSigningIdentity } from "../src/conversation/deviceIdentity.js";
import {
  devicesMissingProviderEnvelope, openCloudProviderSecret, sealCloudProviderSecret,
} from "../src/conversation/cloudProviders.js";

const secret = { apiKey: "sk-test-provider-key-unique", accountId: "acct" };

describe("shared cloud provider keys", () => {
  it("lets a second device open a key the first device sealed, and the record has no plaintext", async () => {
    const writer = await createDeviceSigningIdentity("device-a");
    const reader = await createDeviceSigningIdentity("device-b");
    const sealed = await sealCloudProviderSecret(secret, [
      { deviceId: writer.deviceId, publicKey: writer.publicKey },
      { deviceId: reader.deviceId, publicKey: reader.publicKey },
    ]);
    expect(JSON.stringify(sealed)).not.toContain(secret.apiKey);
    expect(JSON.stringify(sealed)).not.toContain(secret.accountId);
    expect(await openCloudProviderSecret(sealed, reader.deviceId, reader.privateKey)).toEqual(secret);
    expect(await openCloudProviderSecret(sealed, writer.deviceId, writer.privateKey)).toEqual(secret);
    await expect(openCloudProviderSecret(sealed, "device-c", reader.privateKey)).rejects.toThrow(/no copy/);
  });

  it("names devices that enrolled after the key was sealed", async () => {
    const writer = await createDeviceSigningIdentity("device-a");
    const sealed = await sealCloudProviderSecret(secret, [{ deviceId: writer.deviceId, publicKey: writer.publicKey }]);
    expect(devicesMissingProviderEnvelope(sealed, [writer.deviceId, "device-b"])).toEqual(["device-b"]);
  });
});
