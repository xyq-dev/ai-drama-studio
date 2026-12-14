import { createHash, randomInt } from "node:crypto";
import { comfyUiShotSelectionSchema,officialVoiceRoute,realMediaAuthorizationSchema,realMediaGenerateSchema,realMediaQuoteRequestSchema,type AutoStoryboardImageProviderKey,type ComfyUiAvailability,type RealMediaConfiguration,
  type RealMediaCapability,type SpeechCapabilities,type SpeechGenerationInput,type SpeechGenerationPort,type SpeechBatchDispatchRef } from "@ai-drama/contracts";
import { passesAutoStoryboardDashScopeImageRuntimeGate,passesAutoStoryboardImageRuntimeGate,realMediaInputHash,realMediaJobKind } from "@ai-drama/domain";
import { assertComfyUiImageInput, assertComfyUiPromptText, canonicalOpenAiImageBaseUrl } from "@ai-drama/providers";
import { PersistenceError,assertSpeechGenerationInputInTransaction,assertSpeechBatchDispatchInTransaction,bindSpeechBatchJobInTransaction,freezeComfyUiReference,type JobPersistenceService,type MediaAssetStore,
  adoptAutoStoryboardImage,assertAutoStoryboardSource,autoStoryboardMediaReadiness,freezeAutoStoryboardSource,readAutoEpisodeStoryboardSources,
  readAutoStoryboardShots,requireAutoEpisodeStoryboardShot,requireAutoStoryboardSelection,storeActorId,
  type RealMediaStore,type FrozenRealMediaInput,type MediaAssetRecord } from "@ai-drama/database";
import { adoptComfyUiImage, listComfyUiShotMedia } from "./comfyui-shot-media";
import type { StudioContext } from "./studio.service";
type MediaTransactionClient=Parameters<MediaAssetStore["prepareRealShotGenerationInTransaction"]>[0];
export interface RealMediaContentReader {
  readVerified(asset:{storageProvider:string;objectKey:string;byteSize:number;checksumSha256:string},scope:{workspaceId:string;projectId:string;maxBytes:number}):Promise<Buffer>;
  /** Optional reader for source_kind=UPLOAD objects under uploads/{workspace}/{project}/… */
  readUpload?(asset:{storageProvider:string;objectKey:string;byteSize:number;checksumSha256:string},scope:{workspaceId:string;projectId:string;maxBytes:number}):Promise<Buffer>;
}
export interface RealMediaServiceOptions {
  workspaceId:string;enabled:boolean;readEnabled?:boolean;store:RealMediaStore;jobs:JobPersistenceService;assets:MediaAssetStore;
  configurationFor(capability:RealMediaCapability,client?:MediaTransactionClient):Promise<RealMediaConfiguration|null>;
  /**
   * Resolve image.generate for a specific adapted Provider (page choice / frozen snapshot).
   * Falls back to configurationFor("image.generate") when absent (process default only).
   */
  configurationForImageProvider?(providerKey:AutoStoryboardImageProviderKey,client?:MediaTransactionClient):Promise<RealMediaConfiguration|null>;
  /** Official MiniMax speech-2.8-hd configuration. Independent of configurationFor("audio.tts") Bailian. */
  minimaxTtsConfigurationFor?(client?:MediaTransactionClient):Promise<RealMediaConfiguration|null>;
  /** Creator speech only. A null result must not fall back to a legacy provider. */
  speechConfigurationFor?(client?:MediaTransactionClient):Promise<RealMediaConfiguration|null>;
  comfyUiConfigurationFor?(client?:MediaTransactionClient):Promise<RealMediaConfiguration|null>;
  comfyUiReadiness?():Promise<ComfyUiAvailability>;
  speechCatalog?(workspaceId:string,projectId:string):Promise<SpeechCapabilities>;
  /** Enabled storyboard vendor. Null keeps the existing page choice. */
  featureImageProvider?:()=>Promise<AutoStoryboardImageProviderKey|null>;
  /** Explicit Bailian voice enablement. Null or MiniMax never falls back to Bailian, ElevenLabs, or qwen. */
  featureVoiceVendor?:()=>Promise<"minimax"|"bailian"|null>;
  /** Locks the enabled feature version onto a queued media job. Bookkeeping only; a failure must not be thrown. */
  onFeatureMediaTask?:(input:{jobId:string;projectId:string;shotRevisionId:string;actorId:string})=>Promise<void>;
  objects?:RealMediaContentReader;
  characterReferenceGate?:"legacy"|"strict";
}
export class RealMediaService {
  constructor(private readonly options:RealMediaServiceOptions){}
  async capabilities(projectId:string){
    const ready=this.options.enabled&&this.options.store.receiptReady()&&await this.options.store.storageReady().catch(()=>false);
    const capabilities:RealMediaCapability[]=[];
    const unavailableCapabilities:Record<string,string>={};
    if(this.options.characterReferenceGate==="strict")unavailableCapabilities["video.generate"]="REAL_MEDIA_REFERENCE_PROFILE_UNSUPPORTED";
    if(ready)for(const capability of ["image.generate","video.generate","audio.tts","audio.music"] as const){
      if(capability==="video.generate"&&this.options.characterReferenceGate==="strict")continue;
      const config=await this.modelConfiguration(capability);if(config?.enabled)capabilities.push(capability);
    }
    // Project existence is checked by quote/generate under the established media gates.
    const readAvailable=(this.options.readEnabled??this.options.enabled)&&Boolean(this.options.objects)&&await this.options.store.storageReady().catch(()=>false);
    const comfyui = this.options.comfyUiReadiness
      ? ready ? await this.comfyUiAvailability() : { status:"unavailable",workflows:[] } as const
      : undefined;
    const available=capabilities.length>0 || comfyui?.status==="available";
    return {projectId,readAvailable,unavailableCapabilities,available,reasonCode:!ready?"REAL_MEDIA_NOT_READY":!available?"REAL_MEDIA_PROVIDER_DISABLED":null,capabilities,actualCost:"unknown",singleOperation:true,...(comfyui?{comfyui}:{})};
  }
  private async comfyUiAvailability():Promise<ComfyUiAvailability>{
    const status=await this.options.comfyUiReadiness?.().catch(():ComfyUiAvailability => ({status:"unreachable",workflows:[]}));
    if(!status)return {status:"unconfigured",workflows:[]};
    if(status.status==="available" && !await this.options.comfyUiConfigurationFor?.())return {status:"unavailable",workflows:[]};
    return status;
  }
  async comfyUiShot(projectId:string,shotRevisionId:string){
    if(!(this.options.readEnabled??this.options.enabled))throw new PersistenceError("REAL_MEDIA_NOT_READY","Authenticated media access is not configured");
    await this.options.store.requireReady();
    const configuration=await this.options.comfyUiConfigurationFor?.();
    return this.options.store.transaction(client=>listComfyUiShotMedia(client,
      {workspaceId:this.options.workspaceId,projectId,shotRevisionId},configuration?.parameters.targetedCancellation===true));
  }
  async selectComfyUiImage(projectId:string,shotRevisionId:string,body:unknown,actorId=storeActorId()){
    if(!(this.options.readEnabled??this.options.enabled))throw new PersistenceError("REAL_MEDIA_NOT_READY","Authenticated media access is not configured");
    const parsed=comfyUiShotSelectionSchema.safeParse(body);
    if(!parsed.success)throw new PersistenceError("VALIDATION_ERROR","Invalid image selection");
    return this.options.store.transaction(async client=>{
      await this.options.store.requireReady(client);
      // The video/production source gate requires the approved shot, approved scene, and current script.
      await this.options.assets.prepareRealShotGenerationInTransaction(client,this.options.workspaceId,projectId,shotRevisionId,"video.generate");
      return adoptComfyUiImage(client,{workspaceId:this.options.workspaceId,projectId,shotRevisionId},{...parsed.data,actorId});
    });
  }
  async autoStoryboards(projectId:string,runId:string){
    const scope={workspaceId:this.options.workspaceId,projectId,runId};
    const receiptAvailable=await this.options.store.storageReady().catch(()=>false);
    return this.options.store.transaction(async client=>{
      const sources=await readAutoEpisodeStoryboardSources(client,scope);
      const mediaAccess=this.autoStoryboardMediaAccess()&&receiptAvailable;
      const readiness=await autoStoryboardMediaReadiness(client);
      const {characterReferencesAvailable}=readiness;
      const selectionAvailable=mediaAccess&&readiness.selectionAvailable;
      const imageAvailable=mediaAccess&&this.options.enabled&&this.options.store.receiptReady()
        &&(await this.anyAutoStoryboardImageConnected(client));
      const sourcesShots=sources.flatMap(episode=>episode.shots);
      const shots=mediaAccess?await readAutoStoryboardShots(client,scope,sourcesShots,selectionAvailable,receiptAvailable)
        :sourcesShots.map(shot=>({...shot,state:"ready" as const,jobId:null,quoteId:null,previewAssetId:null,keptAssetId:null}));
      const results=new Map(shots.map(shot=>[shot.shotRevisionId,shot]));
      return {imageAvailable,selectionAvailable,characterReferencesAvailable,episodes:sources.map(episode=>({
        ...episode,shots:episode.shots.flatMap(shot=>results.get(shot.shotRevisionId)??[]),
      }))};
    });
  }
  async selectAutoStoryboardImage(projectId:string,runId:string,shotRevisionId:string,body:unknown,actorId=storeActorId()){
    if(!this.autoStoryboardMediaAccess())throw new PersistenceError("AUTO_STORYBOARD_SELECTION_UNAVAILABLE","Storyboard image selection is not available");
    const parsed=comfyUiShotSelectionSchema.safeParse(body);
    if(!parsed.success)throw new PersistenceError("VALIDATION_ERROR","Invalid image selection");
    const scope={workspaceId:this.options.workspaceId,projectId,runId};
    return this.options.store.transaction(async client=>{
      await this.options.store.requireReady(client);
      await requireAutoStoryboardSelection(client);
      await this.prepareAutoStoryboardShot(client,projectId,shotRevisionId);
      await requireAutoEpisodeStoryboardShot(client,scope,shotRevisionId);
      return adoptAutoStoryboardImage(client,scope,shotRevisionId,{...parsed.data,actorId});
    });
  }
  private async ready(client?:MediaTransactionClient){
    if(!this.options.enabled||!this.options.store.receiptReady())throw new PersistenceError("REAL_MEDIA_NOT_READY","Real media is not configured");
    await this.options.store.requireReady(client);
  }
  async quote(projectId:string,shotRevisionId:string,body:unknown,actorId=storeActorId()){
    const parsed=realMediaQuoteRequestSchema.safeParse(body);
    if(!parsed.success)throw new PersistenceError("VALIDATION_ERROR","Invalid real media quote request");
    if(parsed.data.autoStoryboardRunId){
      if(parsed.data.capability!=="image.generate"||parsed.data.comfyui||parsed.data.sourceImageAssetId){
        throw new PersistenceError("VALIDATION_ERROR","Auto storyboards accept only the saved shot image request");
      }
      // An enabled feature configuration wins. Otherwise the page choice, then openai-media, is unchanged.
      const locked=await this.options.featureImageProvider?.()??null;
      const imageProvider=locked ?? parsed.data.imageProvider ?? "openai-media";
      return this.quoteAutoStoryboard(projectId,shotRevisionId,parsed.data.autoStoryboardRunId,actorId,imageProvider);
    }
    await this.ready();
    if(parsed.data.capability==="video.generate"&&this.options.characterReferenceGate==="strict")throw new PersistenceError("REAL_MEDIA_REFERENCE_PROFILE_UNSUPPORTED","The first-frame video profile cannot prove strict selected character references");
    const comfyui=parsed.data.comfyui;
    if(comfyui&&(parsed.data.capability!=="image.generate"||parsed.data.sourceImageAssetId)){
      throw new PersistenceError("VALIDATION_ERROR","ComfyUI accepts only image generation and a scoped reference asset");
    }
    const config=await this.configuration(parsed.data.capability,undefined,Boolean(comfyui));
    if(comfyui){
      const readiness=await this.comfyUiAvailability();
      if(readiness.status!=="available"){
        throw new PersistenceError(readiness.status==="missing_dependencies"?"COMFYUI_DEPENDENCIES_MISSING":"COMFYUI_UNAVAILABLE","ComfyUI is not ready for image generation");
      }
    }
    const frozen=await this.options.store.transaction(async client=>{
      const source=await this.options.assets.prepareRealShotGenerationInTransaction(client,this.options.workspaceId,projectId,shotRevisionId,parsed.data.capability);
      const sourceText=comfyui?.prompt??(parsed.data.capability==="audio.tts"?source.dialogue??"":source.promptText.trim());
      if(!sourceText.trim()||sourceText.length>4100)throw new PersistenceError("VALIDATION_ERROR","Saved media source text is empty or too long");
      const input:FrozenRealMediaInput={schema:"real-media.v1",shotRevisionId,capability:parsed.data.capability,sourceText,
        sourceHash:createHash("sha256").update(sourceText).digest("hex"),configuration:config,characterReferenceGate:this.options.characterReferenceGate??"legacy"};
      if(comfyui){
        try {
          assertComfyUiPromptText(sourceText);
          input.comfyui={...assertComfyUiImageInput(config,{workflowId:comfyui.workflowId,width:comfyui.width,height:comfyui.height,
            seed:randomInt(0,2**32),...(comfyui.referenceAssetId?{referenceAssetId:comfyui.referenceAssetId}:{})}),
            sourceShotPromptHash:createHash("sha256").update(source.promptText.trim()).digest("hex")};
        } catch {
          throw new PersistenceError("VALIDATION_ERROR","Invalid ComfyUI workflow, dimensions or reference image");
        }
        if(comfyui.referenceAssetId)input.sourceImage=await freezeComfyUiReference(client,
          {workspaceId:this.options.workspaceId,projectId},comfyui.referenceAssetId);
      }else if(parsed.data.capability==="video.generate"){
        if(!parsed.data.sourceImageAssetId)throw new PersistenceError("REAL_MEDIA_SOURCE_REQUIRED","Select a generated first frame");
        // Generated first frames join a succeeded real-media job; UploadSession assets use source_kind=UPLOAD (no job).
        const result=await client.query(`SELECT asset.* FROM asset
          WHERE asset.id=$1 AND asset.workspace_id=$2 AND asset.project_id=$3 AND asset.source_shot_revision_id=$4
          AND asset.kind='IMAGE' AND asset.status='ACTIVE' AND asset.storage_provider='s3' AND asset.mime_type='image/png'
          AND (
            (asset.source_kind='UPLOAD' AND asset.source_generation_job_id IS NULL)
            OR EXISTS (
              SELECT 1 FROM generation_job job
               WHERE job.id=asset.source_generation_job_id AND job.state='SUCCEEDED'
                 AND job.input_snapshot->>'schema'='real-media.v1'
            )
          )
          FOR SHARE OF asset`,[parsed.data.sourceImageAssetId,this.options.workspaceId,projectId,shotRevisionId]);
        if(!result.rows[0])throw new PersistenceError("REAL_MEDIA_SOURCE_INVALID","First frame is not available for this shot");
        input.sourceImage={assetId:parsed.data.sourceImageAssetId,checksumSha256:String(result.rows[0].checksum_sha256)};
      }else if(parsed.data.sourceImageAssetId)throw new PersistenceError("VALIDATION_ERROR","This operation does not accept a first frame");
      return input;
    });
    const quote=await this.options.store.createQuote({workspaceId:this.options.workspaceId,projectId,actorId,frozen});
    if(comfyui)return {...quote,estimateBasis:"self-hosted-resource-estimate" as const};
    return parsed.data.capability==="image.generate" ? {...quote,imageModel:config.model} : quote;
  }
  private async quoteAutoStoryboard(projectId:string,shotRevisionId:string,runId:string,actorId:string,imageProvider:AutoStoryboardImageProviderKey){
    if(!this.options.enabled||!this.autoStoryboardMediaAccess()||!this.options.store.receiptReady()||!await this.options.store.storageReady().catch(()=>false)){
      throw new PersistenceError("AUTO_STORYBOARD_IMAGE_UNAVAILABLE","Storyboard images are unavailable");
    }
    const configuration=await this.autoStoryboardConfiguration(imageProvider);
    const scope={workspaceId:this.options.workspaceId,projectId,runId};
    const frozen=await this.options.store.transaction(async client=>{
      await requireAutoStoryboardSelection(client);
      await this.prepareAutoStoryboardShot(client,projectId,shotRevisionId);
      const source=await freezeAutoStoryboardSource(client,scope,shotRevisionId);
      return {schema:"real-media.v1",capability:"image.generate",shotRevisionId,configuration,...source} satisfies FrozenRealMediaInput;
    });
    return this.options.store.createQuote({workspaceId:scope.workspaceId,projectId,actorId,frozen});
  }
  private autoStoryboardMediaAccess(){
    return (this.options.readEnabled??this.options.enabled)&&Boolean(this.options.objects);
  }
  private async prepareAutoStoryboardShot(client:MediaTransactionClient,projectId:string,shotRevisionId:string){
    try{return await this.options.assets.prepareRealShotGenerationInTransaction(client,this.options.workspaceId,projectId,shotRevisionId,"image.generate");}
    catch(error){
      if(error instanceof PersistenceError&&["REVIEW_REQUIRED","STALE_RECALCULATION_PENDING","SERIES_MEDIA_NOT_ENABLED"].includes(error.code)){
        throw new PersistenceError("AUTO_STORYBOARD_SOURCE_NOT_READY","Storyboard source needs a current reviewed script and scene");
      }
      throw error;
    }
  }
  private async resolveImageConfiguration(providerKey:AutoStoryboardImageProviderKey,client?:MediaTransactionClient){
    const configuration=this.options.configurationForImageProvider
      ? await this.options.configurationForImageProvider(providerKey,client)
      : await this.options.configurationFor("image.generate",client);
    return configuration?.providerKey===providerKey ? configuration : null;
  }
  private async modelConfiguration(capability:RealMediaCapability,client?:MediaTransactionClient){
    const bound=capability==="image.generate" ? await this.options.featureImageProvider?.() : null;
    return bound ? this.resolveImageConfiguration(bound,client) : this.options.configurationFor(capability,client);
  }
  private async anyAutoStoryboardImageConnected(client?:MediaTransactionClient):Promise<boolean>{
    const bound=await this.options.featureImageProvider?.();
    const candidates=bound ? [bound] : ["openai-media","dashscope-media"] as const;
    for(const provider of candidates){
      try{await this.autoStoryboardConfiguration(provider,client);return true;}catch{/* try the other */}
    }
    return false;
  }
  private async autoStoryboardConfiguration(providerKey:AutoStoryboardImageProviderKey="openai-media",client?:MediaTransactionClient){
    const configuration=await this.resolveImageConfiguration(providerKey,client);
    if(providerKey==="openai-media"){
      // Budget/origin/region gate is shared with auto-creation options.media reporting.
      if(passesAutoStoryboardImageRuntimeGate(configuration)){
        try{
          const url=String(configuration.parameters.baseUrl);
          if(canonicalOpenAiImageBaseUrl(url)===url)return configuration;
        }catch{/* Invalid OpenAI image origin. */}
      }
      throw new PersistenceError("AUTO_STORYBOARD_IMAGE_UNAVAILABLE","OpenAI storyboard images are unavailable");
    }
    if(passesAutoStoryboardDashScopeImageRuntimeGate(configuration))return configuration;
    throw new PersistenceError("AUTO_STORYBOARD_IMAGE_UNAVAILABLE","Bailian qwen-image-3.0 storyboard images are unavailable");
  }
  async authorize(projectId:string,body:unknown,actorId=storeActorId()){
    await this.ready();const parsed=realMediaAuthorizationSchema.safeParse(body);
    if(!parsed.success)throw new PersistenceError("VALIDATION_ERROR","Confirm one quoted paid operation and its exact budget");
    return this.options.store.authorize({workspaceId:this.options.workspaceId,projectId,actorId,...parsed.data});
  }
  async costExposure(projectId:string){await this.options.store.requireReady();return this.options.store.costExposure(this.options.workspaceId,projectId);}
  async generate(projectId:string,shotRevisionId:string,body:unknown,context:StudioContext){
    const parsed=realMediaGenerateSchema.safeParse(body);
    if(!parsed.success)throw new PersistenceError("VALIDATION_ERROR","Invalid real media authorization");
    return this.createJob(projectId,shotRevisionId,parsed.data,context);
  }
  private async createJob(projectId:string,shotRevisionId:string,input:{quoteId:string;budgetAuthorizationId:string},context:StudioContext,speech?:SpeechGenerationInput,batchOperation?:SpeechBatchDispatchRef){
    const { openInstalledHold } = await import("../membership/creator-task-guard");
    let feature: "video" | "voice" | "image";
    if(!context.idempotencyKey||!/^[-A-Za-z0-9_.:]{1,200}$/.test(context.idempotencyKey))throw new PersistenceError("IDEMPOTENCY_KEY_REQUIRED","An idempotency key is required");
    const routeKey=speech?`/speech-plans/${speech.planRevisionId}/lines/${speech.lineId}/generate`:`/projects/${projectId}/shot-revisions/${shotRevisionId}/real-media/generate`;
    const requestIdentity=speech?{...input,lineInputRevisionId:speech.lineInputRevisionId,inputHash:speech.inputHash}:input;
    const created=await this.options.jobs.createAndQueueWorkflowJob({workspaceId:this.options.workspaceId,actorId:context.actorId,
      httpMethod:"POST",routeKey,key:context.idempotencyKey,requestHash:realMediaInputHash(requestIdentity),expiresAt:new Date("9999-12-31T00:00:00Z")},async client=>{
      await this.ready(client);
      // Also inspect ordinary routes: a batch-owned quote cannot escape its cancellation/dispatch fence.
      await assertSpeechBatchDispatchInTransaction(client,batchOperation,{speech,...input,idempotencyKey:context.idempotencyKey!,actorId:context.actorId});
      const snapshot=await this.options.store.consumeAuthorization(client,{workspaceId:this.options.workspaceId,projectId,actorId:context.actorId,...input});
      if(snapshot.shotRevisionId!==shotRevisionId)throw new PersistenceError("REAL_MEDIA_INPUT_CHANGED","Quote belongs to another shot");
      if(snapshot.autoStoryboard&&!this.autoStoryboardMediaAccess())throw new PersistenceError("AUTO_STORYBOARD_IMAGE_UNAVAILABLE","Storyboard images are unavailable");
      if(snapshot.capability==="video.generate"&&this.options.characterReferenceGate==="strict")throw new PersistenceError("REAL_MEDIA_REFERENCE_PROFILE_UNSUPPORTED","The first-frame video profile cannot prove strict selected character references");
      const frozenImageProvider=snapshot.autoStoryboard
        &&(snapshot.configuration.providerKey==="openai-media"||snapshot.configuration.providerKey==="dashscope-media")
        ? snapshot.configuration.providerKey : null;
      if(frozenImageProvider){
        const bound=await this.options.featureImageProvider?.();
        if(bound&&bound!==frozenImageProvider)throw new PersistenceError("REAL_MEDIA_CONFIGURATION_CHANGED","Storyboard provider changed; obtain a new quote");
      }
      const current=frozenImageProvider?await this.autoStoryboardConfiguration(frozenImageProvider,client)
        :snapshot.speech&&(this.options.speechConfigurationFor||this.options.featureVoiceVendor)?await this.activeSpeechConfiguration(client)
        :snapshot.configuration.providerKey==="minimax-tts"?await this.minimaxTtsConfiguration(client)
        :await this.configuration(snapshot.capability,client,snapshot.configuration.providerKey==="comfyui");
      if(realMediaInputHash(current)!==realMediaInputHash(snapshot.configuration))throw new PersistenceError("REAL_MEDIA_CONFIGURATION_CHANGED","Provider configuration changed; obtain a new quote");
      const source=snapshot.autoStoryboard?await this.prepareAutoStoryboardShot(client,projectId,shotRevisionId)
        :await this.options.assets.prepareRealShotGenerationInTransaction(client,this.options.workspaceId,projectId,shotRevisionId,snapshot.capability);
      if(speech){
        if(!snapshot.speech||realMediaInputHash(snapshot.speech)!==realMediaInputHash(speech))throw new PersistenceError("REAL_MEDIA_INPUT_CHANGED","Speech input changed since quote");
        await assertSpeechGenerationInputInTransaction(client,speech);
      }else if(snapshot.autoStoryboard){
        await requireAutoStoryboardSelection(client);
        await assertAutoStoryboardSource(client,{workspaceId:this.options.workspaceId,projectId},snapshot);
      }else{
        if(snapshot.speech)throw new PersistenceError("REAL_MEDIA_INPUT_CHANGED","Use the speech line generation route");
        const text=snapshot.capability==="audio.tts"?source.dialogue??"":source.promptText.trim();
        if(snapshot.comfyui){
          if(snapshot.comfyui.sourceShotPromptHash!==createHash("sha256").update(text).digest("hex"))
            throw new PersistenceError("REAL_MEDIA_INPUT_CHANGED","Saved source text changed; obtain a new quote");
          if(snapshot.sourceImage){
            const reference=await freezeComfyUiReference(client,{workspaceId:this.options.workspaceId,projectId},snapshot.sourceImage.assetId);
            if(realMediaInputHash(reference)!==realMediaInputHash(snapshot.sourceImage))
              throw new PersistenceError("REAL_MEDIA_INPUT_CHANGED","Reference image changed; obtain a new quote");
          }
        }else if(text!==snapshot.sourceText)throw new PersistenceError("REAL_MEDIA_INPUT_CHANGED","Saved source text changed; obtain a new quote");
      }
      feature = snapshot.capability.startsWith("video") ? "video" : snapshot.capability === "audio.tts" ? "voice" : "image";
      return {workspaceId:this.options.workspaceId,projectId,sourceShotRevisionId:shotRevisionId,type:realMediaJobKind(snapshot.capability),
        requestedBy:context.actorId,kind:realMediaJobKind(snapshot.capability),inputHash:realMediaInputHash(snapshot),inputSnapshot:snapshot,traceId:context.traceId};
    },async(client,created)=>{
      const hold = await openInstalledHold(context, feature, projectId, routeKey, { transaction: client, taskKey: created.jobId });
      if (hold.denied) throw new PersistenceError("MEMBERSHIP_DENIED", hold.denied.message);
      await this.options.store.bindAuthorization(client,input.quoteId,created);
      if(batchOperation)await bindSpeechBatchJobInTransaction(client,batchOperation,created);
    });
    if(created.body.jobId)await this.options.onFeatureMediaTask?.({jobId:created.body.jobId,projectId,shotRevisionId,actorId:context.actorId}).catch(()=>undefined);
    return created;
  }
  private async configuration(capability:RealMediaCapability,client?:MediaTransactionClient,comfyui=false){
    const config=comfyui?await this.options.comfyUiConfigurationFor?.(client):await this.modelConfiguration(capability,client);
    if(!config?.enabled||config.capability!==capability)throw new PersistenceError("REAL_MEDIA_PROVIDER_DISABLED","This media provider is unavailable");
    return config;
  }
  private async minimaxTtsConfiguration(client?:MediaTransactionClient){
    const config=await this.options.minimaxTtsConfigurationFor?.(client);
    if(!config?.enabled||config.capability!=="audio.tts"||config.providerKey!=="minimax-tts"||config.model!=="speech-2.8-hd"){
      throw new PersistenceError("REAL_MEDIA_PROVIDER_DISABLED","Official MiniMax speech-2.8-hd is unavailable");
    }
    return config;
  }
  private async activeSpeechConfiguration(client?:MediaTransactionClient){
    if(!this.options.speechConfigurationFor){
      return officialVoiceRoute(await this.options.featureVoiceVendor?.()??null)==="bailian"
        ? this.configuration("audio.tts",client) : this.minimaxTtsConfiguration(client);
    }
    const config=await this.options.speechConfigurationFor(client);
    if(!config?.enabled||config.capability!=="audio.tts"
      ||!(config.providerKey==="dashscope-media"&&config.model==="qwen3-tts-flash"
        ||config.providerKey==="minimax-tts"&&config.model==="speech-2.8-hd")){
      throw new PersistenceError("REAL_MEDIA_PROVIDER_DISABLED","Selected speech profile is unavailable");
    }
    return config;
  }
  speechPort():SpeechGenerationPort{
    return {
      capabilities:async(workspaceId,projectId)=>{
        if(workspaceId!==this.options.workspaceId||!this.options.enabled||!this.options.store.receiptReady()||!await this.options.store.storageReady().catch(()=>false))return {available:false,reasonCode:"REAL_MEDIA_NOT_READY",catalogVersion:"none",voices:[]};
        return this.options.speechCatalog?this.options.speechCatalog(workspaceId,projectId):{available:false,reasonCode:"SPEECH_PROVIDER_NOT_CONFIGURED",catalogVersion:"none",voices:[]};
      },
      quote:async(input)=>{
        await this.ready();if(input.workspaceId!==this.options.workspaceId)throw new PersistenceError("NOT_FOUND","Workspace not found");
        const config=await this.activeSpeechConfiguration();
        if(config.providerKey==="dashscope-media"){
          if(config.model!=="qwen3-tts-flash"){
            throw new PersistenceError("REAL_MEDIA_PROVIDER_DISABLED","Enabled Bailian voice is not the qwen3-tts-flash adapter");
          }
          const maxChars=Math.min(600,input.voice.capabilities.maxTextCharacters??600);
          if(input.voice.providerKey!==config.providerKey||input.voice.model!==config.model
            ||input.voice.providerConfigurationId!==config.id||input.voice.providerConfigurationVersion!==config.version
            ||input.voice.modelVersion!==config.version||input.voice.catalogVoiceId!=="dashscope:"+input.voice.voiceId
            ||!["Cherry","Ethan","Serena"].includes(input.voice.voiceId)){
            throw new PersistenceError("SPEECH_CATALOG_CHANGED","Bailian speech voice no longer matches the active catalog");
          }
          if([...input.spokenText].length>maxChars)throw new PersistenceError("SPEECH_LINE_TOO_LONG","Bailian speech exceeds the catalog limit");
          if(input.emotion!=="neutral"||input.speed!==1){
            throw new PersistenceError("SPEECH_VOICE_UNSUPPORTED","Enabled Bailian voice supports neutral delivery at normal speed");
          }
          await this.options.store.transaction(client=>assertSpeechGenerationInputInTransaction(client,input));
          const quote=await this.options.store.createQuote({workspaceId:input.workspaceId,projectId:input.projectId,actorId:storeActorId(),
            frozen:{schema:"real-media.v1",shotRevisionId:input.shotRevisionId,capability:"audio.tts",sourceText:input.spokenText,
              sourceHash:createHash("sha256").update(input.spokenText).digest("hex"),configuration:config,speech:input}});
          return {...quote,inputHash:input.inputHash};
        }
        const maxChars=input.voice.capabilities.maxTextCharacters??2_000;
        if(input.voice.providerKey!=="minimax-tts"||input.voice.model!=="speech-2.8-hd"
          ||input.voice.providerConfigurationId!==config.id||input.voice.providerConfigurationVersion!==config.version
          ||input.emotion!=="neutral"||input.speed!==1||[...input.spokenText].length>maxChars){
          throw new PersistenceError("SPEECH_VOICE_UNSUPPORTED","Official MiniMax speech-2.8-hd supports at most the catalog character limit with neutral delivery at normal speed");
        }
        await this.options.store.transaction(client=>assertSpeechGenerationInputInTransaction(client,input));
        const quote=await this.options.store.createQuote({workspaceId:input.workspaceId,projectId:input.projectId,actorId:storeActorId(),
          frozen:{schema:"real-media.v1",shotRevisionId:input.shotRevisionId,capability:"audio.tts",sourceText:input.spokenText,
            sourceHash:createHash("sha256").update(input.spokenText).digest("hex"),configuration:config,speech:input,
            minimaxSpeech:{schema:"minimax-tts.speech.v1",text:input.spokenText,voiceId:input.voice.voiceId}}});
        return {...quote,inputHash:input.inputHash};
      },
      authorize:async(input)=>{
        if(input.workspaceId!==this.options.workspaceId)throw new PersistenceError("NOT_FOUND","Workspace not found");
        return this.authorize(input.projectId,{quoteId:input.quoteId,maximumAmount:input.maximumAmount,
          confirmedUncertainJobIds:input.confirmedUncertainJobIds,confirmSinglePaidOperation:true},input.actorId);
      },
      generate:async(input)=>{
        const {quoteId,budgetAuthorizationId,actorId,traceId,idempotencyKey,batchOperation,...speechInput}=input;
        const result=await this.createJob(input.projectId,input.shotRevisionId,{quoteId,budgetAuthorizationId},
          {actorId,traceId,idempotencyKey},speechInput,batchOperation);
        return {jobId:result.body.jobId,workflowRunId:result.body.workflowRunId,reused:result.replayed};
      },
    };
  }
  async readAssetContent(assetId:string):Promise<{mimeType:string;bytes:Buffer}>{
    if(!(this.options.readEnabled??this.options.enabled))throw new PersistenceError("REAL_MEDIA_NOT_READY","Authenticated media access is not configured");
    const asset:MediaAssetRecord=await this.options.assets.getWorkspaceAsset(this.options.workspaceId,assetId);
    if(asset.storageProvider!=="s3"||!this.options.objects||!["ACTIVE","STALE","SUPERSEDED"].includes(asset.status))throw new PersistenceError("NOT_FOUND","Media object unavailable");
    const maximum=asset.kind==="VIDEO"?100*1024*1024:asset.kind==="IMAGE"?10*1024*1024:20*1024*1024;
    const scope={workspaceId:this.options.workspaceId,projectId:asset.projectId,maxBytes:maximum};
    // Upload assets use uploads/… keys; provider outputs use real-media/… (strict path check).
    if(asset.objectKey.startsWith(`uploads/${this.options.workspaceId}/${asset.projectId}/`)){
      if(!this.options.objects.readUpload)throw new PersistenceError("NOT_FOUND","Media object unavailable");
      return {mimeType:asset.mimeType,bytes:await this.options.objects.readUpload(asset,scope)};
    }
    return {mimeType:asset.mimeType,bytes:await this.options.objects.readVerified(asset,scope)};
  }
}
