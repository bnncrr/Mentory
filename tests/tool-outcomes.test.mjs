import assert from 'node:assert/strict';
import test from 'node:test';
import {toolOutcome} from '../server/runtime/tool-outcomes.mjs';

const command = value => ({isError:false,value:{kind:'foreground',...value}});

test('missing shell exit facts are neither failed nor treated as a zero exit',()=>{
  for(const receipt of [
    {isError:false},
    {isError:false,value:'[exit code: 7]'},
    command({stderr:{text:'No such file or directory'}}),
    command({exitCode:null,signal:null}),
    command({exitCode:'7'}),
  ])assert.deepEqual(toolOutcome('bash',receipt),{status:'unknown'});
  assert.deepEqual(toolOutcome('read',{}),{status:'unknown'});
  assert.deepEqual(toolOutcome('read',{isError:false}),{status:'completed'});
});

test('foreground exits, background receipts, interruption and tool errors remain distinct',()=>{
  for(const name of ['bash','pwsh']){
    assert.deepEqual(toolOutcome(name,command({exitCode:1})),{status:'failed',reason:'command-exit',exitCode:1});
    assert.deepEqual(toolOutcome(name,command({exitCode:0})),{status:'completed',exitCode:0});
    for(const kind of ['promoted','background'])
      assert.deepEqual(toolOutcome(name,{isError:false,value:{kind,jobId:'private-job'}}),{status:'pending'});
    assert.deepEqual(toolOutcome(name,command({exitCode:0,stopped:'user'})),{status:'stopped'});
    assert.deepEqual(toolOutcome(name,command({exitCode:0,timedOut:true})),{status:'failed',reason:'command-interrupted'});
    assert.deepEqual(toolOutcome(name,command({exitCode:null,signal:'SIGTERM'})),{status:'failed',reason:'command-interrupted'});
    assert.deepEqual(toolOutcome(name,{isError:true}),{status:'failed',reason:'tool-error'});
  }
});
