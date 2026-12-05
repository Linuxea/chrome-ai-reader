/**
 * The podcast voice catalogue — what the options page's two pickers list.
 *
 * Every id here was synthesized by the podcast endpoint on 2026-12-05
 * (scripts/probe-podcast-voices.mjs --catalog; the result is
 * tests/fixtures/podcast/voice-catalog.json, and a test keeps this list
 * inside it). What that run established:
 *
 *   - the four podcast-exclusive voices and the vendor's 2.0 voice list
 *     (`zh_*_uranus_bigtts`, `ICL_uranus_*_tob`) are accepted, with or
 *     without `speaker_info.speakers`;
 *   - the 3.0 ids TRIED are refused — three of them, not the whole 3.0 list:
 *     read-aloud's default `ICL_*_v3` and two `multi_*_v3_uranus_bigtts`,
 *     each of the naming shapes once on its own next to a known-good voice —
 *     with event 153, code 55000000, "resource ID is mismatched with speaker
 *     related resource". An unknown id gets exactly the same answer, which is
 *     how an unusable voice shows up (background/sw-podcast.ts maps it to
 *     `podcast.voiceUnavailable`).
 *
 * So read-aloud's (3.0) voices are not hosts — every one tried was refused,
 * and the refusal names the resource, which is the model generation; the
 * rest of the 3.0 list was not tried — and this is NOT the list
 * read-aloud draws from. The vendor's own list API (`ListSpeakers`) is no
 * way around maintaining this by hand: it is a console OpenAPI signed with
 * the account's Access Key / Secret Key, not with the speech API Key the
 * extension holds. A voice missing here — a cloned one (`S_…`), a newly
 * shipped one, one of the ICL voices left out below — goes in as a custom id.
 *
 * What is in: every Chinese voice of the vendor's 2.0 list whose id starts
 * with `zh_`, plus that list's general-purpose (`通用场景`) ICL voices — 111
 * ids, each one synthesized and echoed back as itself. Left out: its other
 * 175 ICL voices (character and customer-service ones — not tried), the
 * list's foreign-language table (not tried), and its 团子 2.0 —
 * the one id of that list the podcast refused on 2026-12-05 (the same
 * "resource ID is mismatched" answer as the 3.0 ids tried; the vendor's list
 * says that voice is for the mainland region only). Names are the vendor's own
 * with the " 2.0" suffix dropped; the two podcast-exclusive voices of the
 * default series are named after their ids, the podcast doc giving only the
 * series.
 *
 * Only the options page reads this list — the panel and the worker need
 * podcast-voices.ts alone, so this table never reaches their bundles.
 * Chinese text by nature (the podcast is a zh-only feature, the voices are
 * Chinese), hence this file's place on the CJK guard's allowlist. Pure data:
 * Node strips the types off and the probe reads it directly.
 */

export type PodcastVoiceGroup = 'podcast' | 'general' | 'audiobook' | 'dubbing' | 'education' | 'service' | 'roleplay';

export interface PodcastVoice {
  /** What goes into `nlp_texts[].speaker` — the vendor's `voice_type`. */
  id: string;
  /** The vendor's own name, shown as is in either UI language. */
  name: string;
  gender: 'female' | 'male';
  group: PodcastVoiceGroup;
}

const v = (id: string, name: string, group: PodcastVoiceGroup): PodcastVoice => ({
  id,
  name,
  gender: /_female_/.test(id) ? 'female' : 'male',
  group,
});

/** The groups in the order the pickers list them. */
export const PODCAST_VOICE_GROUP_ORDER: readonly PodcastVoiceGroup[] = [
  'podcast',
  'general',
  'audiobook',
  'dubbing',
  'education',
  'service',
  'roleplay',
];

export const PODCAST_VOICE_CATALOG: readonly PodcastVoice[] = [
  // Podcast-exclusive — tuned for a two-host dialogue; the vendor pairs them by series
  v('zh_male_dayixiansheng_v2_saturn_bigtts', '大壹先生', 'podcast'),
  v('zh_female_mizaitongxue_v2_saturn_bigtts', '咪仔同学', 'podcast'),
  v('zh_male_liufei_v2_saturn_bigtts', '刘飞', 'podcast'),
  v('zh_male_xiaolei_v2_saturn_bigtts', '潇磊', 'podcast'),
  // 通用场景
  v('zh_female_vv_uranus_bigtts', 'Vivi', 'general'),
  v('zh_female_xiaohe_uranus_bigtts', '小何', 'general'),
  v('zh_male_m191_uranus_bigtts', '云舟', 'general'),
  v('zh_male_taocheng_uranus_bigtts', '小天', 'general'),
  v('zh_male_liufei_uranus_bigtts', '刘飞', 'general'),
  v('zh_female_sophie_uranus_bigtts', '魅力苏菲', 'general'),
  v('zh_female_qingxinnvsheng_uranus_bigtts', '清新女声', 'general'),
  v('zh_female_tianmeixiaoyuan_uranus_bigtts', '甜美小源', 'general'),
  v('zh_female_tianmeitaozi_uranus_bigtts', '甜美桃子', 'general'),
  v('zh_female_shuangkuaisisi_uranus_bigtts', '爽快思思', 'general'),
  v('zh_female_linjianvhai_uranus_bigtts', '邻家女孩', 'general'),
  v('zh_male_shaonianzixin_uranus_bigtts', '少年梓辛', 'general'),
  v('zh_female_meilinvyou_uranus_bigtts', '魅力女友', 'general'),
  v('zh_female_wenroumama_uranus_bigtts', '温柔妈妈', 'general'),
  v('zh_male_jieshuoxiaoming_uranus_bigtts', '解说小明', 'general'),
  v('zh_female_tvbnv_uranus_bigtts', 'TVB女声', 'general'),
  v('zh_male_yizhipiannan_uranus_bigtts', '译制片男', 'general'),
  v('zh_female_qiaopinv_uranus_bigtts', '俏皮女声', 'general'),
  v('zh_male_linjiananhai_uranus_bigtts', '邻家男孩', 'general'),
  v('zh_male_ruyaqingnian_uranus_bigtts', '儒雅青年', 'general'),
  v('zh_male_wennuanahu_uranus_bigtts', '温暖阿虎', 'general'),
  v('zh_male_naiqimengwa_uranus_bigtts', '奶气萌娃', 'general'),
  v('zh_female_popo_uranus_bigtts', '婆婆', 'general'),
  v('zh_female_gaolengyujie_uranus_bigtts', '高冷御姐', 'general'),
  v('zh_male_aojiaobazong_uranus_bigtts', '傲娇霸总', 'general'),
  v('zh_male_fanjuanqingnian_uranus_bigtts', '反卷青年', 'general'),
  v('zh_female_wenroushunv_uranus_bigtts', '温柔淑女', 'general'),
  v('zh_male_huolixiaoge_uranus_bigtts', '活力小哥', 'general'),
  v('zh_female_mengyatou_uranus_bigtts', '萌丫头', 'general'),
  v('zh_female_tiexinnvsheng_uranus_bigtts', '贴心女声', 'general'),
  v('zh_female_jitangmei_uranus_bigtts', '鸡汤妹妹', 'general'),
  v('zh_male_cixingjieshuonan_uranus_bigtts', '磁性解说男声', 'general'),
  v('zh_male_liangsangmengzai_uranus_bigtts', '亮嗓萌仔', 'general'),
  v('zh_female_kailangjiejie_uranus_bigtts', '开朗姐姐', 'general'),
  v('zh_male_gaolengchenwen_uranus_bigtts', '高冷沉稳', 'general'),
  v('zh_male_shenyeboke_uranus_bigtts', '深夜播客', 'general'),
  v('zh_female_jiaochuannv_uranus_bigtts', '娇喘女声', 'general'),
  v('zh_male_kailangdidi_uranus_bigtts', '开朗弟弟', 'general'),
  v('zh_female_chanmeinv_uranus_bigtts', '谄媚女声', 'general'),
  v('zh_female_qinqienv_uranus_bigtts', '亲切女声', 'general'),
  v('zh_male_kuailexiaodong_uranus_bigtts', '快乐小东', 'general'),
  v('zh_male_kailangxuezhang_uranus_bigtts', '开朗学长', 'general'),
  v('zh_male_youyoujunzi_uranus_bigtts', '悠悠君子', 'general'),
  v('zh_female_wenjingmaomao_uranus_bigtts', '文静毛毛', 'general'),
  v('zh_female_zhixingnv_uranus_bigtts', '知性女声', 'general'),
  v('zh_male_qingshuangnanda_uranus_bigtts', '清爽男大', 'general'),
  v('zh_male_yuanboxiaoshu_uranus_bigtts', '渊博小叔', 'general'),
  v('zh_male_yangguangqingnian_uranus_bigtts', '阳光青年', 'general'),
  v('zh_female_qingchezizi_uranus_bigtts', '清澈梓梓', 'general'),
  v('zh_female_tianmeiyueyue_uranus_bigtts', '甜美悦悦', 'general'),
  v('zh_female_xinlingjitang_uranus_bigtts', '心灵鸡汤', 'general'),
  v('zh_male_wenrouxiaoge_uranus_bigtts', '温柔小哥', 'general'),
  v('zh_female_roumeinvyou_uranus_bigtts', '柔美女友', 'general'),
  v('zh_male_dongfanghaoran_uranus_bigtts', '东方浩然', 'general'),
  v('zh_female_wenrouxiaoya_uranus_bigtts', '温柔小雅', 'general'),
  v('zh_male_tiancaitongsheng_uranus_bigtts', '天才童声', 'general'),
  v('zh_male_guanggaojieshuo_uranus_bigtts', '广告解说', 'general'),
  v('ICL_uranus_zh_female_chunchenvsheng_tob', '纯澈女生', 'general'),
  v('ICL_uranus_zh_female_wenrounvshen_tob', '温柔女神', 'general'),
  v('ICL_uranus_zh_female_wenrouwenya_tob', '温柔文雅', 'general'),
  v('ICL_uranus_zh_female_zhixinjiejie_tob', '知心姐姐', 'general'),
  v('ICL_uranus_zh_female_yuanqitianmei_tob', '元气甜妹', 'general'),
  v('ICL_uranus_zh_female_tiexinguimi_tob', '贴心闺蜜', 'general'),
  v('ICL_uranus_zh_female_tiexinmeimei_tob', '贴心妹妹', 'general'),
  v('ICL_uranus_zh_female_wenroubaiyueguang_tob', '温柔白月光', 'general'),
  v('ICL_uranus_zh_female_chuliannvyou_tob', '初恋女友', 'general'),
  v('ICL_uranus_zh_female_zhixingwenwan_tob', '知性温婉', 'general'),
  v('ICL_uranus_zh_male_yangyang_tob', '炀炀', 'general'),
  v('ICL_uranus_zh_male_huoposhuanglang_tob', '活泼爽朗', 'general'),
  v('ICL_uranus_zh_male_kailangqingkuai_tob', '开朗轻快', 'general'),
  v('ICL_uranus_zh_male_lengkugege_tob', '冷酷哥哥', 'general'),
  v('ICL_uranus_zh_male_nuanxintitie_tob', '暖心体贴', 'general'),
  v('ICL_uranus_zh_male_jilingxiaohuo_tob', '机灵小伙', 'general'),
  v('ICL_uranus_zh_male_shuaizhenxiaohuo_tob', '率真小伙', 'general'),
  // 有声阅读
  v('zh_female_xiaoxue_uranus_bigtts', '儿童绘本', 'audiobook'),
  v('zh_male_baqiqingshu_uranus_bigtts', '霸气青叔', 'audiobook'),
  v('zh_male_xuanyijieshuo_uranus_bigtts', '悬疑解说', 'audiobook'),
  v('zh_female_shaoergushi_uranus_bigtts', '少儿故事', 'audiobook'),
  // 视频配音
  v('zh_female_peiqi_uranus_bigtts', '佩奇猪', 'dubbing'),
  v('zh_male_sunwukong_uranus_bigtts', '猴哥', 'dubbing'),
  v('zh_male_dayi_uranus_bigtts', '大壹', 'dubbing'),
  v('zh_female_mizai_uranus_bigtts', '黑猫侦探社咪仔', 'dubbing'),
  v('zh_female_jitangnv_uranus_bigtts', '鸡汤女', 'dubbing'),
  v('zh_female_liuchangnv_uranus_bigtts', '流畅女声', 'dubbing'),
  v('zh_male_ruyayichen_uranus_bigtts', '儒雅逸辰', 'dubbing'),
  // 教育场景
  v('zh_female_yingyujiaoxue_uranus_bigtts', 'Tina老师', 'education'),
  // 客服场景
  v('zh_female_kefunvsheng_uranus_bigtts', '暖阳女声', 'service'),
  // 角色扮演
  v('zh_female_cancan_uranus_bigtts', '知性灿灿', 'roleplay'),
  v('zh_female_sajiaoxuemei_uranus_bigtts', '撒娇学妹', 'roleplay'),
  v('zh_female_zhishuaiyingzi_uranus_bigtts', '直率英子', 'roleplay'),
  v('zh_male_silang_uranus_bigtts', '四郎', 'roleplay'),
  v('zh_male_qingcang_uranus_bigtts', '擎苍', 'roleplay'),
  v('zh_male_xionger_uranus_bigtts', '熊二', 'roleplay'),
  v('zh_female_yingtaowanzi_uranus_bigtts', '樱桃丸子', 'roleplay'),
  v('zh_male_lanyinmianbao_uranus_bigtts', '懒音绵宝', 'roleplay'),
  v('zh_female_gufengshaoyu_uranus_bigtts', '古风少御', 'roleplay'),
  v('zh_male_lubanqihao_uranus_bigtts', '鲁班七号', 'roleplay'),
  v('zh_female_linxiao_uranus_bigtts', '林潇', 'roleplay'),
  v('zh_female_lingling_uranus_bigtts', '玲玲姐姐', 'roleplay'),
  v('zh_female_chunribu_uranus_bigtts', '春日部姐姐', 'roleplay'),
  v('zh_male_tangseng_uranus_bigtts', '唐僧', 'roleplay'),
  v('zh_male_zhuangzhou_uranus_bigtts', '庄周', 'roleplay'),
  v('zh_male_zhubajie_uranus_bigtts', '猪八戒', 'roleplay'),
  v('zh_female_ganmaodianyin_uranus_bigtts', '感冒电音姐姐', 'roleplay'),
  v('zh_female_nvleishen_uranus_bigtts', '女雷神', 'roleplay'),
  v('zh_female_wuzetian_uranus_bigtts', '武则天', 'roleplay'),
  v('zh_female_gujie_uranus_bigtts', '顾姐', 'roleplay'),
];

/** The catalogue entry for an id (trimmed); undefined for a custom or empty one. */
export function findPodcastVoice(id: string | undefined): PodcastVoice | undefined {
  const wanted = id?.trim();
  return wanted ? PODCAST_VOICE_CATALOG.find((voice) => voice.id === wanted) : undefined;
}
