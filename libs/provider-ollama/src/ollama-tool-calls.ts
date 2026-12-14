export function createOllamaToolMapper(streamId: string): (call: { name: string; arguments: Record<string, unknown> }) => { type: 'tool_call_delta'; index: number; id: string; name: string; argumentsDelta: string } {
  let nextIndex = 0;

  return ({ name, arguments: args }) => {
    const index = nextIndex++;
    return {
      type: 'tool_call_delta',
      index,
      id: 'tc-' + streamId + '-' + index,
      name,
      argumentsDelta: JSON.stringify(args) as string,
    };
  };
}
