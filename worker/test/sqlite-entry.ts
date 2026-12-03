import { DeviceAccount } from '../src/device-account';

export { DeviceAccount };

interface SqliteEnv { DEVICE_ACCOUNTS: DurableObjectNamespace }

export default {
  async fetch(request: Request, env: SqliteEnv): Promise<Response> {
    const id = env.DEVICE_ACCOUNTS.idFromName('_fx:account');
    return env.DEVICE_ACCOUNTS.get(id).fetch(new Request(request, {
      method: 'POST',
      body: JSON.stringify({
        op: 'create', realm: 'fixture', view: {
          account_id: 'account', generation: 1, provider: 'google', issuer: 'https://fixture.cloudflareaccess.com',
          subject_hash: 'subject', profile: { name: 'u-fixture', displayName: 'Your profile' }, grants: [],
          deleted: false, deletion_verifier: 'a'.repeat(64), spare_verifier: 'b'.repeat(64),
          installation_count: 0, log_count: 0, targets_by_profile: { 'u-fixture': [] },
          credential_issued_at: 1, realm: 'fixture', epoch: 0, apple_deleted: false, target_revision: 0,
        },
      }),
    }));
  },
};
