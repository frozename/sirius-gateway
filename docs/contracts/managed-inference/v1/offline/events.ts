// Pre-existing phases pin their settlement figures (offline/joined.ts and
// mini/rehearse.ts assert 2,500 nanos), so tool-free bodies keep the original
// 10-in/3-out usage. Only the new client-side tool-loop phase, which sends
// tools and pins no figure, uses the larger 100-in/20-out numbers.
const toolLoop = (body: any) => Array.isArray(body.tools) && body.tools.length > 0;
const usage = (body: any) => ({
  input_tokens: toolLoop(body) ? 100 : 10,
  cache_read_input_tokens: 0,
  cache_creation_input_tokens: 0,
  output_tokens: 0,
});
const gptUsage = (body: any) => ({
  input_tokens: toolLoop(body) ? 100 : 10,
  input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
  output_tokens: toolLoop(body) ? 20 : 3,
  total_tokens: toolLoop(body) ? 120 : 13,
});

function messagesEvents(body: any) {
  const result = (body.messages as any[]).some(
    (m) =>
      m.role === 'user' &&
      Array.isArray(m.content) &&
      m.content.some((b: any) => b.type === 'tool_result'),
  );
  const blocks = toolLoop(body) && !result;
  return [
    {
      type: 'message_start',
      message: {
        type: 'message',
        role: 'assistant',
        id: 'msg_fixture',
        model: body.model,
        content: [],
        usage: usage(body),
      },
    },
    blocks
      ? {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'tool_use', id: 'toolu_fixture', name: 'read', input: {} },
        }
      : { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    blocks
      ? {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'input_json_delta', partial_json: '{"path":"fixture.txt"}' },
        }
      : { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'APPROVED' } },
    { type: 'content_block_stop', index: 0 },
    {
      type: 'message_delta',
      delta: { stop_reason: blocks ? 'tool_use' : 'end_turn' },
      usage: { output_tokens: toolLoop(body) ? 20 : 3 },
    },
    { type: 'message_stop' },
  ];
}

function responsesEvents(body: any) {
  const result =
    Array.isArray(body.input) &&
    body.input.some((i: any) => i.type === 'function_call_output');
  const call = toolLoop(body) && !result;
  const arguments_ = '{"path":"fixture.txt"}';
  return [
    // Event shapes mirror what capture-pi.ts records from the real Pi stream
    // against the pinned client, so the offline fixture cannot drift from the
    // grammar the pinned SDK parses.
    { type: 'response.created', response: { id: 'resp_fixture', status: 'in_progress', model: body.model } },
    ...(call
      ? [
          {
            type: 'response.output_item.added',
            output_index: 0,
            item: {
              type: 'function_call',
              id: 'fc_fixture',
              call_id: 'call_fixture',
              name: 'read',
              arguments: '',
              status: 'in_progress',
            },
          },
          {
            type: 'response.function_call_arguments.delta',
            item_id: 'fc_fixture',
            output_index: 0,
            delta: arguments_,
          },
          {
            type: 'response.output_item.done',
            output_index: 0,
            item: {
              type: 'function_call',
              id: 'fc_fixture',
              call_id: 'call_fixture',
              name: 'read',
              arguments: arguments_,
              status: 'completed',
            },
          },
        ]
      : [
          {
            type: 'response.output_item.added',
            output_index: 0,
            item: { type: 'message', id: 'msg_1', role: 'assistant', content: [] },
          },
          {
            type: 'response.content_part.added',
            item_id: 'msg_1',
            output_index: 0,
            content_index: 0,
            part: { type: 'output_text', text: '' },
          },
          {
            type: 'response.output_text.delta',
            item_id: 'msg_1',
            output_index: 0,
            content_index: 0,
            delta: 'APPROVED',
          },
          {
            type: 'response.output_item.done',
            output_index: 0,
            item: {
              type: 'message',
              id: 'msg_1',
              role: 'assistant',
              status: 'completed',
              content: [{ type: 'output_text', text: 'APPROVED' }],
            },
          },
        ]),
    {
      type: 'response.completed',
      response: {
        id: 'resp_fixture',
        model: body.model,
        status: 'completed',
        usage: gptUsage(body),
      },
    },
  ];
}

export function fake(body: any) {
  const events = body.messages ? messagesEvents(body) : responsesEvents(body);
  return new Response(
    events.map((e) => 'event: ' + e.type + '\ndata: ' + JSON.stringify(e) + '\n\n').join(''),
    { headers: { 'content-type': 'text/event-stream' } },
  );
}
