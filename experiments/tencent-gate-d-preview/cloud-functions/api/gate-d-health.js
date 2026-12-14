export async function onRequestPost({request}){
  let body={};try{body=await request.json();}catch{return Response.json({ok:false,error:'INVALID_JSON'},{status:400});}
  if(body.prompt||body.content||body.api_key||body.authorization)return Response.json({ok:false,error:'CONTENT_OR_SECRET_NOT_ALLOWED'},{status:400});
  return Response.json({ok:true,test_only:true,runtime:'edgeone-cloud-functions-node',ai_execution_mode:'preview_mock',provider_called:false},{headers:{'Cache-Control':'no-store'}});
}
