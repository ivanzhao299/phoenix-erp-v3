export type Fields = Record<string, string>;
export type Actor = {
  id: string;
  person: string;
  login: string;
  label: string;
  office: 'CONFIG' | 'CONTROL' | 'MEMBER';
  sid: string;
};
export type Item = {
  id: string;
  code: string;
  company: string;
  kind: string;
  version: number;
  state: string;
  data: Fields;
};
export type Entry = {
  dependencies?: Record<string, number>;
  id: string;
  company: string;
  kind: string;
  version: number;
  data: Fields;
  state: string;
};
export class Refusal extends Error {
  constructor(
    message: string,
    public status = 409,
  ) {
    super(message);
  }
}
export function ensure(ok: unknown, msg: string, status = 409): asserts ok {
  if (!ok) throw new Refusal(msg, status);
}
export function field(value: unknown, label: string, max = 120) {
  ensure(
    typeof value === 'string' && value.trim().length > 0 && value.length <= max && !/\p{Cc}/u.test(value),
    label + '填写不正确',
    400,
  );
  return value.trim();
}
export const uuid = (value: unknown) => {
  ensure(
    typeof value === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value),
    '标识无效',
    400,
  );
  return value.toLowerCase();
};
export const normalize = (value: string) => value.normalize('NFKC').trim().toLowerCase();
