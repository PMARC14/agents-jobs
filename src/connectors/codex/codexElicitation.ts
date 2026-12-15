/** Wire contract: codex-cli 0.167.0 McpServerElicitationRequestParams/Response. */
export function elicitationForm(params: any) {
  if (typeof params?.message !== 'string') throw new Error('elicitation requires message');
  const properties = params.requestedSchema?.properties ?? {};
  const fields = Object.keys(properties);
  const field = fields.length === 1 ? properties[fields[0]] : undefined;
  const choices =
    field?.enum ??
    field?.oneOf?.map((entry: any) => entry.const) ??
    field?.items?.enum ??
    field?.items?.anyOf?.map((entry: any) => entry.const);
  const options = Array.isArray(choices)
    ? choices.filter((value: unknown) => typeof value === 'string')
    : undefined;
  const typeOf = (name: string) =>
    Array.isArray(properties[name]?.enum) ? 'enum' : String(properties[name]?.type ?? 'any');
  const listing =
    params.mode !== 'url' && fields.length > 1
      ? `\nReply with a JSON object with these fields: ${fields.map(name => `${name} (${typeOf(name)})`).join(', ')}`
      : '';
  return {
    question:
      (params.mode === 'url' ? `${params.message}\n${params.url}` : params.message) + listing,
    options,
    reply(answer?: string): object {
      if (answer === undefined) return { action: 'decline' };
      const word = answer.trim().toLowerCase();
      if (word === 'decline' || word === 'cancel') return { action: 'decline' };
      if (params.mode === 'url')
        return word === 'no' ? { action: 'decline' } : { action: 'accept' };
      if (fields.length === 0)
        return word === 'no' ? { action: 'decline' } : { action: 'accept', content: {} };
      let content: Record<string, unknown>;
      try {
        if (fields.length === 1) {
          const value = field.type === 'string' ? answer : JSON.parse(answer);
          if (
            (field.type === 'boolean' && typeof value !== 'boolean') ||
            (['integer', 'number'].includes(field.type) &&
              (typeof value !== 'number' || !Number.isFinite(value))) ||
            (field.type === 'integer' && !Number.isInteger(value)) ||
            (field.type === 'array' &&
              (!Array.isArray(value) || value.some(v => typeof v !== 'string'))) ||
            (options &&
              (Array.isArray(value)
                ? value.some(v => !options.includes(v))
                : !options.includes(value)))
          )
            return { action: 'decline' };
          content = { [fields[0]]: value };
        } else {
          content = JSON.parse(answer);
          if (!content || typeof content !== 'object' || Array.isArray(content))
            return { action: 'decline' };
        }
      } catch {
        return { action: 'decline' };
      }
      return { action: 'accept', content };
    },
  };
}
