import {handleGateDRequest} from '../../server/gate-d-auth-bridge.js';

export function onRequestPost({request,env}){return handleGateDRequest(request,env);}
