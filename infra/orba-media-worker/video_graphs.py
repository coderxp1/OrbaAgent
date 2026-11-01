"""ComfyUI API graphs for the Orba video presets (video ComfyUI, port 8188).
Wan 2.2 14B (Apache-2.0): text-to-video / image-to-video, lightx2v 4-step LoRAs (fast) or 20-step base (quality).
LTX-2.3 22B distilled (LTX-2 Community License: free below US$10M annual revenue; recorded in presets.json): optional preset.
"""
NEGV = ("色调艳丽，过曝，静态，细节模糊不清，字幕，风格，作品，画作，画面，静止，整体发灰，最差质量，低质量，JPEG压缩残留，丑陋的，残缺的，"
        "多余的手指，画得不好的手部，画得不好的脸部，畸形的，毁容的，形态畸形的肢体，手指融合，静止不动的画面，杂乱的背景，三条腿，背景人很多，倒着走, "
        "subtitles, text, watermark, cartoon")

def wan_length(seconds, fps=16):
    n = int(round(seconds * fps)); n = max(17, min(n, 241)); return ((n - 1) // 4) * 4 + 1

def wan_t2v(prefix, prompt, seconds, w, h, seed=1, negative=None, fast=True):
    L = wan_length(seconds)
    g = {"mh": {"class_type": "UNETLoader", "inputs": {"unet_name": "wan2.2_t2v_high_noise_14B_fp16.safetensors", "weight_dtype": "default"}},
         "mlo": {"class_type": "UNETLoader", "inputs": {"unet_name": "wan2.2_t2v_low_noise_14B_fp16.safetensors", "weight_dtype": "default"}},
         "c": {"class_type": "CLIPLoader", "inputs": {"clip_name": "umt5_xxl_fp8_e4m3fn_scaled.safetensors", "type": "wan", "device": "default"}},
         "p": {"class_type": "CLIPTextEncode", "inputs": {"clip": ["c", 0], "text": prompt}},
         "n": {"class_type": "CLIPTextEncode", "inputs": {"clip": ["c", 0], "text": (negative + ", " if negative else "") + NEGV}},
         "v": {"class_type": "VAELoader", "inputs": {"vae_name": "wan_2.1_vae.safetensors"}},
         "lat": {"class_type": "EmptyHunyuanLatentVideo", "inputs": {"width": w, "height": h, "length": L, "batch_size": 1}},
         "d": {"class_type": "VAEDecode", "inputs": {"samples": ["k2", 0], "vae": ["v", 0]}},
         "cv": {"class_type": "CreateVideo", "inputs": {"images": ["d", 0], "fps": 16}},
         "sv": {"class_type": "SaveVideo", "inputs": {"video": ["cv", 0], "filename_prefix": prefix, "format": "mp4", "codec": "h264"}}}
    _wan_samplers(g, "lat", seed, fast, "t2v")
    return g, L

def wan_i2v(prefix, image_name, prompt, seconds, w, h, seed=1, negative=None, fast=True):
    L = wan_length(seconds)
    g = {"mh": {"class_type": "UNETLoader", "inputs": {"unet_name": "wan2.2_i2v_high_noise_14B_fp16.safetensors", "weight_dtype": "default"}},
         "mlo": {"class_type": "UNETLoader", "inputs": {"unet_name": "wan2.2_i2v_low_noise_14B_fp16.safetensors", "weight_dtype": "default"}},
         "c": {"class_type": "CLIPLoader", "inputs": {"clip_name": "umt5_xxl_fp8_e4m3fn_scaled.safetensors", "type": "wan", "device": "default"}},
         "p": {"class_type": "CLIPTextEncode", "inputs": {"clip": ["c", 0], "text": prompt}},
         "n": {"class_type": "CLIPTextEncode", "inputs": {"clip": ["c", 0], "text": (negative + ", " if negative else "") + NEGV}},
         "v": {"class_type": "VAELoader", "inputs": {"vae_name": "wan_2.1_vae.safetensors"}},
         "img": {"class_type": "LoadImage", "inputs": {"image": image_name}},
         "i2v": {"class_type": "WanImageToVideo", "inputs": {"positive": ["p", 0], "negative": ["n", 0], "vae": ["v", 0], "width": w, "height": h, "length": L, "batch_size": 1, "start_image": ["img", 0]}},
         "d": {"class_type": "VAEDecode", "inputs": {"samples": ["k2", 0], "vae": ["v", 0]}},
         "cv": {"class_type": "CreateVideo", "inputs": {"images": ["d", 0], "fps": 16}},
         "sv": {"class_type": "SaveVideo", "inputs": {"video": ["cv", 0], "filename_prefix": prefix, "format": "mp4", "codec": "h264"}}}
    _wan_samplers(g, "i2v", seed, fast, "i2v")
    return g, L

def _wan_samplers(g, cond, seed, fast, kind):
    pos, neg, lat = (([cond, 0], [cond, 1], [cond, 2]) if cond == "i2v" else (["p", 0], ["n", 0], ["lat", 0]))
    if fast:
        lh = f"wan2.2_{kind}_lightx2v_4steps_lora_v1{'.1' if kind=='t2v' else ''}_high_noise.safetensors"
        ll = f"wan2.2_{kind}_lightx2v_4steps_lora_v1{'.1' if kind=='t2v' else ''}_low_noise.safetensors"
        g["lh"] = {"class_type": "LoraLoaderModelOnly", "inputs": {"model": ["mh", 0], "lora_name": lh, "strength_model": 1.0}}
        g["ll"] = {"class_type": "LoraLoaderModelOnly", "inputs": {"model": ["mlo", 0], "lora_name": ll, "strength_model": 1.0}}
        g["msh"] = {"class_type": "ModelSamplingSD3", "inputs": {"model": ["lh", 0], "shift": 5.0}}
        g["msl"] = {"class_type": "ModelSamplingSD3", "inputs": {"model": ["ll", 0], "shift": 5.0}}
        steps, split, cfg = 4, 2, 1.0
    else:
        g["msh"] = {"class_type": "ModelSamplingSD3", "inputs": {"model": ["mh", 0], "shift": 8.0}}
        g["msl"] = {"class_type": "ModelSamplingSD3", "inputs": {"model": ["mlo", 0], "shift": 8.0}}
        steps, split, cfg = 20, 10, 3.5
    g["k1"] = {"class_type": "KSamplerAdvanced", "inputs": {"model": ["msh", 0], "add_noise": "enable", "noise_seed": seed, "steps": steps, "cfg": cfg, "sampler_name": "euler", "scheduler": "simple", "positive": pos, "negative": neg, "latent_image": lat, "start_at_step": 0, "end_at_step": split, "return_with_leftover_noise": "enable"}}
    g["k2"] = {"class_type": "KSamplerAdvanced", "inputs": {"model": ["msl", 0], "add_noise": "disable", "noise_seed": 0, "steps": steps, "cfg": cfg, "sampler_name": "euler", "scheduler": "simple", "positive": pos, "negative": neg, "latent_image": ["k1", 0], "start_at_step": split, "end_at_step": 10000, "return_with_leftover_noise": "disable"}}

# ---- LTX-2.3 (optional preset) ----
LTX_CKPT = 'ltx-2.3-22b-distilled-fp8.safetensors'; LTX_GEMMA = 'gemma_3_12B_it_fp4_mixed.safetensors'
LTX_LORA = 'ltx_2.3_22b_distilled_1.1_lora_dynamic_fro09_avg_rank_111_bf16.safetensors'; LTX_UPS = 'ltx-2.3-spatial-upscaler-x2-1.1.safetensors'
LTX_NEG = 'pc game, console game, video game, cartoon, childish, ugly, text, watermark'
SIG1 = '1.0, 0.99375, 0.9875, 0.98125, 0.975, 0.909375, 0.725, 0.421875, 0.0'; SIG2 = '0.85, 0.7250, 0.4219, 0.0'

def ltx_t2v(prefix, prompt, seconds, w, h, seed=1, negative=None, fps=24, image_name=None):
    length = int(round(fps * seconds / 8)) * 8 + 1
    g = {}
    def N(i, ct, **inp): g[str(i)] = {'class_type': ct, 'inputs': inp}; return [str(i), 0]
    def O(ref, slot): return [ref[0], slot]
    model = N(1, 'CheckpointLoaderSimple', ckpt_name=LTX_CKPT); vae = O(model, 2)
    model = N(2, 'LoraLoaderModelOnly', model=model, lora_name=LTX_LORA, strength_model=0.5)
    clip = N(3, 'LTXAVTextEncoderLoader', text_encoder=LTX_GEMMA, ckpt_name=LTX_CKPT, device='default')
    pos = N(4, 'CLIPTextEncode', clip=clip, text=prompt); negc = N(5, 'CLIPTextEncode', clip=clip, text=(negative + ', ' if negative else '') + LTX_NEG)
    cond = N(6, 'LTXVConditioning', positive=pos, negative=negc, frame_rate=float(fps)); cpos = O(cond, 0); cneg = O(cond, 1)
    avae = N(11, 'LTXVAudioVAELoader', ckpt_name=LTX_CKPT)
    alat = N(12, 'LTXVEmptyLatentAudio', frames_number=length, frame_rate=float(fps), batch_size=1, audio_vae=avae)
    w1, h1 = w // 2, h // 2
    empty = N(15, 'EmptyLTXVLatentVideo', width=w1, height=h1, length=length, batch_size=1)
    vlat1 = empty
    if image_name:
        img = N(7, 'LoadImage', image=image_name); pre = N(8, 'LTXVPreprocess', image=img, img_compression=18)
        vlat1 = N(16, 'LTXVImgToVideoInplace', vae=vae, image=pre, latent=empty, strength=0.7, bypass=False)
    av1 = N(17, 'LTXVConcatAVLatent', video_latent=vlat1, audio_latent=alat)
    g1 = N(18, 'CFGGuider', model=model, positive=cpos, negative=cneg, cfg=1.0)
    samp = N(19, 'KSamplerSelect', sampler_name='euler'); s1 = N(20, 'ManualSigmas', sigmas=SIG1); n1 = N(21, 'RandomNoise', noise_seed=seed)
    out1 = N(22, 'SamplerCustomAdvanced', noise=n1, guider=g1, sampler=samp, sigmas=s1, latent_image=av1)
    sep1 = N(23, 'LTXVSeparateAVLatent', av_latent=out1); v1 = O(sep1, 0); a1 = O(sep1, 1)
    upm = N(24, 'LatentUpscaleModelLoader', model_name=LTX_UPS)
    up = N(25, 'LTXVLatentUpsampler', samples=v1, upscale_model=upm, vae=vae)
    vlat2 = up
    if image_name:
        vlat2 = N(26, 'LTXVImgToVideoInplace', vae=vae, image=pre, latent=up, strength=1.0, bypass=False)
    av2 = N(27, 'LTXVConcatAVLatent', video_latent=vlat2, audio_latent=a1)
    crop = N(28, 'LTXVCropGuides', positive=cpos, negative=cneg, latent=v1)
    g2 = N(29, 'CFGGuider', model=model, positive=O(crop, 0), negative=O(crop, 1), cfg=1.0)
    s2 = N(30, 'ManualSigmas', sigmas=SIG2); n2 = N(31, 'RandomNoise', noise_seed=seed + 1)
    out2 = N(32, 'SamplerCustomAdvanced', noise=n2, guider=g2, sampler=samp, sigmas=s2, latent_image=av2)
    sep2 = N(33, 'LTXVSeparateAVLatent', av_latent=out2); v2 = O(sep2, 0); a2 = O(sep2, 1)
    imgs = N(34, 'VAEDecodeTiled', samples=v2, vae=vae, tile_size=768, overlap=64, temporal_size=4096, temporal_overlap=4)
    audo = N(35, 'LTXVAudioVAEDecode', samples=a2, audio_vae=avae)
    vid = N(36, 'CreateVideo', images=imgs, fps=float(fps), audio=audo)
    N(37, 'SaveVideo', video=vid, filename_prefix=prefix, format='mp4', codec='h264')
    return g, length
