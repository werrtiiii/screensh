process.on('message',request=>{
  if(request.action==='stop'&&process.argv[2]==='block-stop'||request.action==='sources'&&process.argv[2]==='block-sources')while(true){}
  if(request.action==='sources'&&process.argv[2]==='block-idle')setTimeout(()=>{while(true){}},20);
  if(process.argv[2]==='probe-error'){
    if(request.encoder==='slow')return setTimeout(()=>process.send({id:request.id,result:true}),180);
    if(request.action==='sources'||request.action==='check-video-encoder')return process.send({id:request.id,error:'probe failed'});
  }
  process.send({id:request.id,result:request.action==='sources'?[{id:'source',type:'window',name:'test'}]:{width:320,height:180,bitrate:400}});
});
process.on('disconnect',()=>process.exit(0));
