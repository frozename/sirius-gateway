export function fake(body: any) {
  const events = body.messages
    ? [
        {
          type: 'message_start',
          message: {
            type: 'message',
            role: 'assistant',
            id: 'msg_fixture',
            model: body.model,
            content: [],
            usage: {
              cache_read_input_tokens: 0,
              cache_creation_input_tokens: 0,
              input_tokens: 10,
              output_tokens: 0,
            },
          },
        },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'APPROVED' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } },
        { type: 'message_stop' },
      ]
    : [
        { type: 'response.created', response: { id: 'resp_fixture', status: 'in_progress' } },
        {
          type: 'response.output_item.added',
          item: { type: 'message', id: 'msg_1', role: 'assistant', content: [] },
        },
        { type: 'response.content_part.added', part: { type: 'output_text', text: '' } },
        { type: 'response.output_text.delta', delta: 'APPROVED' },
        {
          type: 'response.output_item.done',
          item: {
            type: 'message',
            id: 'msg_1',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'APPROVED' }],
          },
        },
        {
          type: 'response.completed',
          response: {
            id: 'resp_fixture',
            model: body.model,
            status: 'completed',
            usage: {
              input_tokens: 10,
              input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
              output_tokens: 3,
              total_tokens: 13,
            },
          },
        },
      ];
  return new Response(
    events.map((e) => 'event: ' + e.type + '\ndata: ' + JSON.stringify(e) + '\n\n').join(''),
    { headers: { 'content-type': 'text/event-stream' } },
  );
}
