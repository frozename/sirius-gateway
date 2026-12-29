import {expect,test} from 'bun:test';
import {toCapabilityMatrix} from '../model-discovery.service';

test('only a model the provider marks agentic advertises tools and JSON', () => {
  const info = { id: 'only-model', provider:'openai', ownedBy:'example-owner', contextWindow:65536 };
  const prev = process.env.SIRIUS_ONLY_MODEL;
  try {
    expect(toCapabilityMatrix(info,'openai').capabilities.tools).toBe(false);
    expect(toCapabilityMatrix({...info,agentic:true},'openai').capabilities.tools).toBe(true);
    expect(toCapabilityMatrix({...info,agentic:true},'openai').capabilities.jsonMode).toBe(true);
    // Discovery never reads SIRIUS_ONLY_MODEL itself: the provider listing decides.
    process.env.SIRIUS_ONLY_MODEL = info.id;
    expect(toCapabilityMatrix(info,'openai').capabilities.tools).toBe(false);
    expect(toCapabilityMatrix(info,'openai').capabilities.jsonMode).toBe(false);
  } finally {
    if(prev===undefined)delete process.env.SIRIUS_ONLY_MODEL;
    else process.env.SIRIUS_ONLY_MODEL=prev;
  }
});
