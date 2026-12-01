"""Independent contract examples and adversarial checks; all inputs synthetic."""
import ast
from copy import deepcopy
import importlib.util
import json
from pathlib import Path
import re
import unittest

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('unified_validation', ROOT / 'scripts/validate-unified-schema.py')
contract = importlib.util.module_from_spec(spec)
spec.loader.exec_module(contract)
EXAMPLES = ROOT / 'docs/schema/unified-v1/examples'


def example(number):
    return json.loads(next(EXAMPLES.glob(f'{number:02}-*.json')).read_text(encoding='utf-8'))


def item(response):
    return response['data']['items'][0]


def variant(response):
    return item(response)['variants'][0]


class ContractTests(unittest.TestCase):
    def test_deferred_variants_never_promise_a_file_or_measured_4k(self):
        response = example(27)
        contract.validate(response)
        pending = item(response)['variants'][-1]
        for key, value in [('delivery', {'kind': 'file', 'sources': [{'url': 'https://media.example.test/false.mp4'}]}), ('metadata', {'width': 3840, 'height': 2160, 'evidence': 'probe'})]:
            changed = deepcopy(response)
            item(changed)['variants'][-1][key] = value
            with self.assertRaises(ValueError):
                contract.validate(changed)
        changed = deepcopy(response)
        item(changed)['default']['variant_id'] = pending['id']
        with self.assertRaises(ValueError):
            contract.validate(changed)
        item(response)['variants'] = [pending]
        item(response)['default'] = None
        item(response)['default_unavailable_reason'] = 'needs_resolve'
        contract.validate(response)

    def rejects(self, number, mutate):
        response = example(number)
        mutate(response)
        with self.assertRaises(ValueError):
            contract.validate(response)

    def test_all_design_examples_independently_validate(self):
        for path in sorted(EXAMPLES.glob('*.json')):
            with self.subTest(path=path.name):
                contract.validate(json.loads(path.read_text(encoding='utf-8')))

    def test_structure_rejects_old_and_unknown_shapes(self):
        changes = [
            lambda r: r.update(schema_version='0.9'),
            lambda r: r.update(code=200),
            lambda r: r['data'].update(url='https://media.example.test/old.mp4'),
            lambda r: r['data'].update(video_backup=[]),
            lambda r: item(r).pop('default'),
            lambda r: item(r).update(id=123),
            lambda r: variant(r).update(resources=[]),
            lambda r: variant(r)['delivery'].update(kind='mystery'),
            lambda r: variant(r)['delivery']['sources'][0].update(headers={'Cookie': 'placeholder'}),
            lambda r: variant(r)['delivery']['sources'][0].update(size_bytes=0),
        ]
        for index, change in enumerate(changes):
            with self.subTest(index=index):
                self.rejects(2, change)

    def test_default_is_an_exact_local_file_reference(self):
        changes = [
            lambda r: item(r)['default'].update(variant_id='missing'),
            lambda r: item(r)['default'].update(url='https://media.example.test/another.mp4'),
            lambda r: item(r)['default'].update(access='relay'),
            lambda r: item(r)['default'].update(expires_at='2099-01-01T00:00:00Z'),
            lambda r: item(r).update(default=None, default_unavailable_reason='unavailable'),
            lambda r: item(r).update(default_unavailable_reason='unavailable'),
            lambda r: variant(r)['delivery']['sources'].append({'url': 'https://media.example.test/backup.mp4'}),
            lambda r: variant(r)['delivery']['sources'][0].update(availability='unavailable'),
            lambda r: variant(r)['delivery']['sources'][0].update(expires_at='2000-01-01T00:00:00Z'),
            lambda r: r['data'].update(default_item_id='missing'),
        ]
        for index, change in enumerate(changes):
            with self.subTest(index=index):
                self.rejects(2, change)
        self.rejects(16, lambda r: item(r)['default'].update(variant_id='4k-mux'))
        self.rejects(16, lambda r: item(r).pop('higher_quality_variants'))
        self.rejects(16, lambda r: item(r)['higher_quality_variants'][0].update(requires=['dash']))
        self.rejects(16, lambda r: item(r)['higher_quality_variants'].append(deepcopy(item(r)['higher_quality_variants'][0])))
        self.rejects(16, lambda r: item(r)['variants'][1]['delivery']['resources'][1]['delivery']['sources'][0].update(availability='unavailable'))

    def test_known_higher_file_cannot_be_hidden(self):
        r = example(16)
        high = deepcopy(variant(r))
        high.update(id='4k-file', metadata={'width': 3840, 'height': 2160, 'evidence': 'probe'})
        high['delivery']['sources'][0]['url'] = 'https://media.example.test/high.mp4'
        item(r)['variants'].append(high)
        with self.assertRaises(ValueError):
            contract.validate(r)

    def test_source_identity_expiry_and_null_reason(self):
        self.rejects(18, lambda r: r['data'].pop('generated_at'))
        self.rejects(18, lambda r: item(r)['default'].pop('source_id'))
        self.rejects(21, lambda r: item(r).update(default_unavailable_reason='processing_required'))
        self.rejects(22, lambda r: item(r).update(default_unavailable_reason='needs_refresh'))
        self.rejects(17, lambda r: item(r).update(default_unavailable_reason='needs_resolve'))

    def test_quality_and_composition_are_not_labels(self):
        self.rejects(16, lambda r: variant(r)['metadata'].pop('evidence'))
        self.rejects(16, lambda r: variant(r)['metadata'].update(evidence='mixed', field_evidence={'width': 'probe'}))
        self.rejects(16, lambda r: item(r)['variants'][1]['delivery']['resources'][0]['metadata'].update(has_audio=True))
        self.rejects(16, lambda r: item(r)['variants'][1].update(metadata={'width': 1280, 'height': 720, 'evidence': 'upstream'}))
        self.rejects(14, lambda r: variant(r).update(metadata={'width': 3840, 'height': 2160, 'evidence': 'upstream'}))
        self.rejects(11, lambda r: variant(r)['metadata'].update(mime_type='video/mp4'))

    def test_query_bytes_preserved_and_access_restricted(self):
        for url in ['https://user:pass@media.example.test/v', 'https://media.example.test/v#part', 'https://media.example.test/\\v', 'file:///tmp/video.mp4']:
            with self.subTest(url=url):
                def change(r):
                    variant(r)['delivery']['sources'][0]['url'] = url
                    item(r)['default']['url'] = url
                self.rejects(2, change)
        r = example(2)
        url = 'https://media.example.test/v.mp4?sig=abc%23def%2Bghi%2Fj%3D'
        variant(r)['delivery']['sources'][0]['url'] = url
        item(r)['default']['url'] = url
        contract.validate(r)
        self.assertEqual(item(r)['default']['url'], url)

    def test_credential_fallbacks_accept_same_https_origin(self):
        for primary, alternatives in [
            ('https://media.example.test/video.mp4?signature=old',
             ['https://media.example.test/video.mp4?signature=new']),
            ('https://MEDIA.EXAMPLE.TEST:443/video.mp4',
             ['https://media.example.test/other.mp4?sig=abc%23def',
              'https://media.example.test:443/video.mp4?signature=new']),
            ('https://media.example.test:8443/video.mp4',
             ['https://MEDIA.EXAMPLE.TEST:8443/other.mp4']),
        ]:
            with self.subTest(primary=primary):
                response = example(2)
                source = variant(response)['delivery']['sources'][0]
                source.update(url=primary, fallback_urls=alternatives)
                item(response)['default']['url'] = primary
                unchanged = deepcopy(response)
                contract.validate(response)
                self.assertEqual(response, unchanged)

    def test_credential_fallbacks_reject_invalid_candidates(self):
        primary = 'https://v3-cdn-tos.ppxvod.com/video.mp4?signature=old'
        cases = {
            'cross-origin': ['https://other.example.test/other.mp4'],
            'http-downgrade': ['http://v3-cdn-tos.ppxvod.com/other.mp4'],
            'fragment': ['https://v3-cdn-tos.ppxvod.com/other.mp4#fragment'],
            'userinfo': ['https://user:pass@v3-cdn-tos.ppxvod.com/other.mp4'],
            'primary-duplicate': [primary],
            'different-port': ['https://v3-cdn-tos.ppxvod.com:8443/other.mp4'],
            'invalid-port': ['https://v3-cdn-tos.ppxvod.com:99999/other.mp4'],
            'duplicate-candidates': [primary + 'x', primary + 'x'],
            'empty': [],
            'too-many': [primary + str(i) for i in range(3)],
            'not-array': primary,
        }
        for label, alternatives in cases.items():
            with self.subTest(case=label):
                response = example(2)
                variant(response)['delivery']['sources'][0].update(
                    url=primary, fallback_urls=alternatives)
                item(response)['default']['url'] = primary
                with self.assertRaises(ValueError):
                    contract.validate(response)

    def test_credential_fallbacks_require_direct_https_primary(self):
        for primary, access in [('http://media.example.test/video.mp4', 'direct'),
                                ('/api/media/video', 'relay')]:
            with self.subTest(access=access):
                response = example(2)
                variant(response)['delivery']['sources'][0].update(
                    url=primary, access=access,
                    fallback_urls=['https://media.example.test/other.mp4'])
                item(response)['default'].update(url=primary, access=access)
                with self.assertRaises(ValueError):
                    contract.validate(response)

    def test_relay_direct_url_contract(self):
        response = example(2)
        source = variant(response)['delivery']['sources'][0]
        source.update(
            url='/api/media/weibo?ticket=abc.def',
            access='relay',
            direct_url='https://f.video.weibocdn.com/hd.mp4?token=1',
        )
        item(response)['default'].update(
            url='/api/media/weibo?ticket=abc.def',
            access='relay',
        )
        unchanged = deepcopy(response)
        contract.validate(response)
        self.assertEqual(response, unchanged)

        for label, access, direct in [
            ('non-relay', 'direct', 'https://f.video.weibocdn.com/hd.mp4'),
            ('http-scheme', 'relay', 'http://f.video.weibocdn.com/hd.mp4'),
            ('fragment', 'relay', 'https://f.video.weibocdn.com/hd.mp4#frag'),
            ('userinfo', 'relay', 'https://user:pass@f.video.weibocdn.com/hd.mp4'),
            ('relative-api', 'relay', '/api/media/weibo?ticket=abc'),
            ('empty', 'relay', ''),
        ]:
            with self.subTest(case=label):
                bad = example(2)
                src = variant(bad)['delivery']['sources'][0]
                if access == 'relay':
                    src.update(url='/api/media/weibo?ticket=abc.def', access='relay', direct_url=direct)
                    item(bad)['default'].update(url='/api/media/weibo?ticket=abc.def', access='relay')
                else:
                    src.update(url='https://media.example.test/video.mp4', access='direct', direct_url=direct)
                    item(bad)['default'].update(url='https://media.example.test/video.mp4', access='direct')
                with self.assertRaises(ValueError):
                    contract.validate(bad)

    def test_reordering_and_browser_fetch_do_not_reselect(self):
        r = example(18)
        selected = deepcopy(item(r)['default'])
        item(r)['variants'].reverse()
        for v in item(r)['variants']:
            v['delivery']['sources'].reverse()
            for s in v['delivery']['sources']:
                s['browser_fetch'] = 'blocked'
        contract.validate(r)
        self.assertEqual(item(r)['default'], selected)

    def test_protected_capabilities_require_known_enums_and_field_evidence(self):
        r = example(28)
        contract.validate(r)
        for update in [
            {'hdr_type': 'HDR'}, {'hdr_type': 'hdr10', 'evidence': 'unknown'},
            {'hdr_type': 'hdr10', 'evidence': 'mixed', 'field_evidence': {'width': 'upstream', 'height': 'upstream'}},
        ]:
            changed = deepcopy(r)
            item(changed)['variants'][1]['delivery']['resources'][0]['metadata'].update(update)
            with self.assertRaises(ValueError):
                contract.validate(changed)
        for update in [{'audio_language_role': 'dub'}, {'audio_language': ''}, {'audio_language_role': 'alternate', 'evidence': 'unknown'}]:
            changed = deepcopy(r)
            item(changed)['variants'][1]['delivery']['resources'][1]['metadata'].update(update)
            with self.assertRaises(ValueError):
                contract.validate(changed)
        changed = deepcopy(r)
        item(changed)['variants'][1]['delivery']['resources'][1]['metadata'].pop('audio_language')
        with self.assertRaises(ValueError):
            contract.validate(changed)

    def test_hdr_fps_language_channels_do_not_invent_higher_spatial_quality(self):
        r = example(28)
        contract.validate(r)
        item(r)['higher_quality_variants'] = [{'variant_id': item(r)['variants'][1]['id'], 'requires': ['mux']}]
        with self.assertRaises(ValueError):
            contract.validate(r)

    def test_conflicting_resource_evidence_is_retained_without_false_spatial_order(self):
        r = example(29)
        contract.validate(r)
        self.assertIsNone(contract.dimensions(item(r)['variants'][1]))
        item(r)['higher_quality_variants'] = [{'variant_id': item(r)['variants'][1]['id'], 'requires': ['mux']}]
        with self.assertRaises(ValueError):
            contract.validate(r)

    def test_merged_identity_conflicts_retain_values_and_do_not_invent_geometry(self):
        facts = lambda *values: [{'value': value, 'evidence': 'upstream'} for value in values]
        r = example(28)
        mux = item(r)['variants'][1]
        mux['metadata'] = {'field_conflicts': {'fps': facts(30, 60), 'hdr_type': facts('sdr', 'hdr10')}}
        video = mux['delivery']['resources'][0]['metadata']
        video.pop('width')
        video['field_conflicts'] = {'width': facts(1920, 3840)}
        audio = mux['delivery']['resources'][1]['metadata']
        audio.pop('audio_language')
        audio['field_conflicts'] = {'audio_language': facts('en', 'fr')}
        contract.validate(r)
        self.assertIsNone(contract.dimensions(mux))
        for update in [
            {'fps': facts(60, 60)}, {'fps': facts(60)}, {'fps': facts('30', '60')},
            {'fps': [{'value': 30, 'evidence': 'unknown'}, {'value': 60, 'evidence': 'probe'}]},
            {'hdr_type': facts('sdr', 'HEVC')}, {'unknown': facts(1, 2)},
            {'audio_language': facts('   ', 'en')},
            {'fps': [{'value': 30, 'evidence': 'upstream'}, {'value': 30.0, 'evidence': 'probe'}]},
        ]:
            changed = deepcopy(r)
            item(changed)['variants'][1]['metadata']['field_conflicts'] = update
            with self.assertRaises(ValueError):
                contract.validate(changed)
        changed = deepcopy(r)
        item(changed)['variants'][1]['metadata']['fps'] = 60
        with self.assertRaises(ValueError):
            contract.validate(changed)
        changed = deepcopy(r)
        item(changed)['variants'][1]['delivery']['resources'][1]['metadata'] = {'audio_language': '   ', 'audio_language_role': 'main', 'evidence': 'upstream'}
        with self.assertRaises(ValueError):
            contract.validate(changed)
        changed = deepcopy(r)
        item(changed)['variants'][1]['delivery']['resources'][1]['metadata']['field_conflicts']['fps'] = facts(30, 60)
        with self.assertRaises(ValueError):
            contract.validate(changed)
        changed = deepcopy(r)
        item(changed)['variants'][1]['delivery']['resources'][0]['metadata']['field_conflicts']['has_audio'] = facts(False, True)
        with self.assertRaises(ValueError):
            contract.validate(changed)
        changed = deepcopy(r)
        item(changed)['higher_quality_variants'] = [{'variant_id': mux['id'], 'requires': ['mux']}]
        with self.assertRaises(ValueError):
            contract.validate(changed)

    def test_audible_complete_file_default_eligibility_rules(self):
        # 1. Audible 360p default + 4K split silent video-only + M4A audio-only coexist and pass.
        yt = example(2)
        yt['data']['platform'] = 'youtube'
        yt['data']['source_url'] = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ'
        it = item(yt)
        it.pop('higher_quality_variants', None)
        v360 = {
            'id': 'v-360-audible',
            'label': '360p (含音频)',
            'metadata': {
                'width': 640, 'height': 360, 'has_audio': True,
                'video_codec': 'avc1.42001E', 'audio_codec': 'mp4a.40.2',
                'container': 'mp4', 'extension': 'mp4', 'mime_type': 'video/mp4',
                'evidence': 'upstream',
            },
            'delivery': {
                'kind': 'file',
                'sources': [{'id': 's-360', 'url': 'https://rr1---sn-a.googlevideo.com/videoplayback?itag=18'}],
            },
        }
        v4k_silent = {
            'id': 'v-4k-silent',
            'label': '4K (仅视频无声)',
            'metadata': {
                'width': 3840, 'height': 2160, 'has_audio': False,
                'video_codec': 'vp9', 'container': 'webm', 'extension': 'webm', 'mime_type': 'video/webm',
                'evidence': 'upstream',
            },
            'delivery': {
                'kind': 'file',
                'sources': [{'id': 's-4k', 'url': 'https://rr1---sn-a.googlevideo.com/videoplayback?itag=313'}],
            },
        }
        v_m4a = {
            'id': 'v-m4a-audio',
            'label': '音频 (M4A)',
            'metadata': {
                'has_audio': True, 'audio_codec': 'mp4a.40.2',
                'container': 'm4a', 'extension': 'm4a', 'mime_type': 'audio/mp4',
                'evidence': 'upstream',
            },
            'delivery': {
                'kind': 'file',
                'sources': [{'id': 's-m4a', 'url': 'https://rr1---sn-a.googlevideo.com/videoplayback?itag=140'}],
            },
        }
        it['variants'] = [v4k_silent, v360, v_m4a]
        it['default'] = {'variant_id': 'v-360-audible', 'source_id': 's-360', 'url': v360['delivery']['sources'][0]['url']}
        contract.validate(yt)

        # Selecting the 4K split silent file or M4A audio-only file when an audible complete file exists is rejected.
        for bad_id, bad_src, bad_url in [
            ('v-4k-silent', 's-4k', v4k_silent['delivery']['sources'][0]['url']),
            ('v-m4a-audio', 's-m4a', v_m4a['delivery']['sources'][0]['url']),
        ]:
            wrong_default = deepcopy(yt)
            item(wrong_default)['default'] = {'variant_id': bad_id, 'source_id': bad_src, 'url': bad_url}
            with self.assertRaisesRegex(ValueError, 'default does not identify an eligible complete file'):
                contract.validate(wrong_default)

        # 2. Two audible complete files: selecting lower 360p instead of 720p is rejected.
        v720 = {
            'id': 'v-720-audible',
            'label': '720p (含音频)',
            'metadata': {
                'width': 1280, 'height': 720, 'has_audio': True,
                'video_codec': 'avc1.64001F', 'audio_codec': 'mp4a.40.2',
                'container': 'mp4', 'extension': 'mp4', 'mime_type': 'video/mp4',
                'evidence': 'upstream',
            },
            'delivery': {
                'kind': 'file',
                'sources': [{'id': 's-720', 'url': 'https://rr1---sn-a.googlevideo.com/videoplayback?itag=22'}],
            },
        }
        two_audible = deepcopy(yt)
        item(two_audible)['variants'].append(v720)
        with self.assertRaisesRegex(ValueError, 'default omits a higher eligible file'):
            contract.validate(two_audible)
        item(two_audible)['default'] = {'variant_id': 'v-720-audible', 'source_id': 's-720', 'url': v720['delivery']['sources'][0]['url']}
        contract.validate(two_audible)

        # 3. Only silent video files: highest silent file passes; lower silent file is rejected.
        v1080_silent = {
            'id': 'v-1080-silent',
            'label': '1080p (仅视频无声)',
            'metadata': {
                'width': 1920, 'height': 1080, 'has_audio': False,
                'video_codec': 'vp9', 'container': 'webm', 'extension': 'webm', 'mime_type': 'video/webm',
                'evidence': 'upstream',
            },
            'delivery': {
                'kind': 'file',
                'sources': [{'id': 's-1080', 'url': 'https://rr1---sn-a.googlevideo.com/videoplayback?itag=248'}],
            },
        }
        only_silent = deepcopy(yt)
        item(only_silent)['variants'] = [v4k_silent, v1080_silent, v_m4a]
        item(only_silent)['default'] = {'variant_id': 'v-4k-silent', 'source_id': 's-4k', 'url': v4k_silent['delivery']['sources'][0]['url']}
        contract.validate(only_silent)
        only_silent_low = deepcopy(only_silent)
        item(only_silent_low)['default'] = {'variant_id': 'v-1080-silent', 'source_id': 's-1080', 'url': v1080_silent['delivery']['sources'][0]['url']}
        with self.assertRaisesRegex(ValueError, 'default omits a higher eligible file'):
            contract.validate(only_silent_low)

        # 4. Unknown audio (omitted has_audio) is never forged as has_audio=True.
        v_unknown_360 = deepcopy(v360)
        v_unknown_360['id'] = 'v-360-unknown'
        v_unknown_360['label'] = '360p'
        v_unknown_360['metadata'].pop('has_audio', None)
        v_unknown_360['metadata'].pop('audio_codec', None)
        unknown_only = deepcopy(yt)
        item(unknown_only)['variants'] = [v_unknown_360]
        item(unknown_only)['default'] = {'variant_id': 'v-360-unknown', 'source_id': 's-360', 'url': v_unknown_360['delivery']['sources'][0]['url']}
        contract.validate(unknown_only)

        unknown_plus_4k_silent = deepcopy(yt)
        item(unknown_plus_4k_silent)['variants'] = [v4k_silent, v_unknown_360]
        item(unknown_plus_4k_silent)['default'] = {'variant_id': 'v-360-unknown', 'source_id': 's-360', 'url': v_unknown_360['delivery']['sources'][0]['url']}
        with self.assertRaisesRegex(ValueError, 'default omits a higher eligible file'):
            contract.validate(unknown_plus_4k_silent)

        # 5. Silent video without label "仅视频无声" or optional codec/container/mime_type fields is still recognized via has_audio=False on yt-dlp platforms.
        v4k_minimal_silent = {
            'id': 'v-4k-min-silent',
            'label': '4K',
            'metadata': {'width': 3840, 'height': 2160, 'has_audio': False, 'evidence': 'upstream'},
            'delivery': {'kind': 'file', 'sources': [{'id': 's-4k-min', 'url': 'https://rr1---sn-a.googlevideo.com/videoplayback?itag=313'}]},
        }
        minimal_silent_env = deepcopy(yt)
        item(minimal_silent_env)['variants'] = [v4k_minimal_silent, v360, v_m4a]
        item(minimal_silent_env)['default'] = {'variant_id': 'v-360-audible', 'source_id': 's-360', 'url': v360['delivery']['sources'][0]['url']}
        contract.validate(minimal_silent_env)

        # 6. Legacy platforms (e.g. douyin) keep main spatial selection when high-res silent + lower-res audible coexist.
        legacy_env = deepcopy(yt)
        legacy_env['data']['platform'] = 'douyin'
        legacy_env['data']['source_url'] = 'https://www.douyin.com/video/7000000000000000001'
        item(legacy_env)['variants'] = [v4k_minimal_silent, v360]
        item(legacy_env)['default'] = {'variant_id': 'v-4k-min-silent', 'source_id': 's-4k-min', 'url': v4k_minimal_silent['delivery']['sources'][0]['url']}
        contract.validate(legacy_env)
        legacy_wrong = deepcopy(legacy_env)
        item(legacy_wrong)['default'] = {'variant_id': 'v-360-audible', 'source_id': 's-360', 'url': v360['delivery']['sources'][0]['url']}
        with self.assertRaisesRegex(ValueError, 'default omits a higher eligible file'):
            contract.validate(legacy_wrong)

        # 7. Candidate with only audio_codec, missing video_codec/dimensions, non-audio/* MIME is never misclassified as audio-only on legacy or new platforms.
        v_acodec_only_video = {
            'id': 'v-acodec-video',
            'label': '标清',
            'metadata': {
                'has_audio': True, 'audio_codec': 'mp4a.40.2',
                'container': 'mp4', 'extension': 'mp4', 'mime_type': 'video/mp4',
                'evidence': 'upstream',
            },
            'delivery': {
                'kind': 'file',
                'sources': [{'id': 's-acodec-video', 'url': 'https://rr1---sn-a.googlevideo.com/videoplayback?itag=18'}],
            },
        }
        self.assertFalse(contract.audio_only_file(v_acodec_only_video))
        for platform in ('douyin', 'youtube'):
            env = deepcopy(yt)
            env['data']['platform'] = platform
            item(env)['variants'] = [v_acodec_only_video, v_m4a]
            item(env)['default'] = {
                'variant_id': 'v-acodec-video',
                'source_id': 's-acodec-video',
                'url': v_acodec_only_video['delivery']['sources'][0]['url'],
            }
            contract.validate(env)

        # 8. Instagram 3-tier default preference: explicit audible > unknown-audio MP4 > explicit silent.
        ig = deepcopy(yt)
        ig['data']['platform'] = 'instagram'
        ig['data']['source_url'] = 'https://www.instagram.com/reel/CTApqC8BGWd/'
        v_ig_720_silent = {
            'id': 'v-091f1be2ab5ae766f8148364',
            'label': '720p (仅视频无声)',
            'metadata': {
                'width': 720, 'height': 1280, 'fps': 30, 'has_audio': False, 'hdr_type': 'sdr',
                'video_bitrate_bps': 2403220, 'video_codec': 'avc1.64001F',
                'container': 'mp4', 'extension': 'mp4', 'mime_type': 'video/mp4',
                'evidence': 'upstream',
            },
            'delivery': {
                'kind': 'file',
                'sources': [{'id': 's-2857907234c796d9a6ef9c64', 'url': 'https://scontent-nrt1-1.cdninstagram.com/o1/v/t2/f2/m86/dash720.mp4'}],
            },
        }
        v_ig_480_silent = {
            'id': 'v-5d40cc431fa2398711e2ff5e',
            'label': '480p (仅视频无声)',
            'metadata': {
                'width': 480, 'height': 854, 'fps': 30, 'has_audio': False, 'hdr_type': 'sdr',
                'video_bitrate_bps': 352152, 'video_codec': 'avc1.64001F',
                'container': 'mp4', 'extension': 'mp4', 'mime_type': 'video/mp4',
                'evidence': 'upstream',
            },
            'delivery': {
                'kind': 'file',
                'sources': [{'id': 's-480-silent', 'url': 'https://scontent-nrt1-1.cdninstagram.com/o1/v/t2/f2/m86/dash480.mp4'}],
            },
        }
        v_ig_unknown_mp4 = {
            'id': 'v-a698ab6367a002b2ccbf3d6c',
            'label': '默认画质',
            'metadata': {
                'container': 'mp4', 'extension': 'mp4', 'hdr_type': 'sdr', 'mime_type': 'video/mp4',
                'evidence': 'upstream',
            },
            'delivery': {
                'kind': 'file',
                'sources': [{'id': 's-c91288981d13aec803576095', 'size_bytes': 3362175, 'url': 'https://scontent-nrt1-2.cdninstagram.com/o1/v/t16/f2/m69/progressive.mp4'}],
            },
        }
        v_ig_audio_only = {
            'id': 'v-32efb98f2fc1b1d67263d113',
            'label': '仅音频 M4A (39 kbps)',
            'metadata': {
                'audio_bitrate_bps': 39105, 'audio_codec': 'mp4a.40.5', 'container': 'mp4', 'extension': 'm4a',
                'has_audio': True, 'mime_type': 'audio/mp4', 'sample_rate_hz': 44100,
                'evidence': 'upstream',
            },
            'delivery': {
                'kind': 'file',
                'sources': [{'id': 's-39962a259f58567d6c39058d', 'url': 'https://scontent-nrt1-1.cdninstagram.com/o1/v/t16/f2/m69/audio.mp4'}],
            },
        }

        # 8a. Real CTApqC8BGWd shape: unknown-audio MP4 accepted; 720p silent DASH or M4A audio-only rejected.
        item(ig)['variants'] = [v_ig_720_silent, v_ig_480_silent, v_ig_unknown_mp4, v_ig_audio_only]
        item(ig)['default'] = {
            'variant_id': 'v-a698ab6367a002b2ccbf3d6c',
            'source_id': 's-c91288981d13aec803576095',
            'url': v_ig_unknown_mp4['delivery']['sources'][0]['url'],
        }
        contract.validate(ig)
        for bad_id, bad_src, bad_url in [
            ('v-091f1be2ab5ae766f8148364', 's-2857907234c796d9a6ef9c64', v_ig_720_silent['delivery']['sources'][0]['url']),
            ('v-32efb98f2fc1b1d67263d113', 's-39962a259f58567d6c39058d', v_ig_audio_only['delivery']['sources'][0]['url']),
        ]:
            ig_bad = deepcopy(ig)
            item(ig_bad)['default'] = {'variant_id': bad_id, 'source_id': bad_src, 'url': bad_url}
            with self.assertRaisesRegex(ValueError, 'default does not identify an eligible complete file'):
                contract.validate(ig_bad)

        # 8b. Only silent video tracks on Instagram -> highest silent passes, lower silent rejected.
        ig_only_silent = deepcopy(ig)
        item(ig_only_silent)['variants'] = [v_ig_720_silent, v_ig_480_silent, v_ig_audio_only]
        item(ig_only_silent)['default'] = {
            'variant_id': 'v-091f1be2ab5ae766f8148364',
            'source_id': 's-2857907234c796d9a6ef9c64',
            'url': v_ig_720_silent['delivery']['sources'][0]['url'],
        }
        contract.validate(ig_only_silent)
        ig_only_silent_low = deepcopy(ig_only_silent)
        item(ig_only_silent_low)['default'] = {
            'variant_id': 'v-5d40cc431fa2398711e2ff5e',
            'source_id': 's-480-silent',
            'url': v_ig_480_silent['delivery']['sources'][0]['url'],
        }
        with self.assertRaisesRegex(ValueError, 'default omits a higher eligible file'):
            contract.validate(ig_only_silent_low)

        # 8c. Only unknown-audio MP4 tracks on Instagram -> highest unknown-audio MP4 passes, lower rejected.
        v_ig_unk_720 = deepcopy(v_ig_unknown_mp4)
        v_ig_unk_720['id'] = 'v-ig-unk-720'
        v_ig_unk_720['label'] = '720p'
        v_ig_unk_720['metadata']['width'] = 720
        v_ig_unk_720['metadata']['height'] = 1280
        v_ig_unk_480 = deepcopy(v_ig_unknown_mp4)
        v_ig_unk_480['id'] = 'v-ig-unk-480'
        v_ig_unk_480['label'] = '480p'
        v_ig_unk_480['metadata']['width'] = 480
        v_ig_unk_480['metadata']['height'] = 854
        v_ig_unk_480['delivery']['sources'][0]['id'] = 's-unk-480'
        v_ig_unk_480['delivery']['sources'][0]['url'] = 'https://scontent-nrt1-2.cdninstagram.com/o1/v/t16/f2/m69/unk480.mp4'
        ig_only_unk = deepcopy(ig)
        item(ig_only_unk)['variants'] = [v_ig_unk_480, v_ig_unk_720]
        item(ig_only_unk)['default'] = {
            'variant_id': 'v-ig-unk-720',
            'source_id': 's-c91288981d13aec803576095',
            'url': v_ig_unk_720['delivery']['sources'][0]['url'],
        }
        contract.validate(ig_only_unk)
        ig_only_unk_low = deepcopy(ig_only_unk)
        item(ig_only_unk_low)['default'] = {
            'variant_id': 'v-ig-unk-480',
            'source_id': 's-unk-480',
            'url': v_ig_unk_480['delivery']['sources'][0]['url'],
        }
        with self.assertRaisesRegex(ValueError, 'default omits a higher eligible file'):
            contract.validate(ig_only_unk_low)

        # 8d. Explicit audible + unknown-audio MP4 + silent coexisting on Instagram -> explicit audible wins.
        v_ig_audible = {
            'id': 'v-ig-audible-540',
            'label': '540p (含音频)',
            'metadata': {
                'width': 540, 'height': 960, 'has_audio': True,
                'video_codec': 'avc1.64001F', 'audio_codec': 'mp4a.40.2',
                'container': 'mp4', 'extension': 'mp4', 'mime_type': 'video/mp4',
                'evidence': 'upstream',
            },
            'delivery': {
                'kind': 'file',
                'sources': [{'id': 's-ig-audible-540', 'url': 'https://scontent-nrt1-2.cdninstagram.com/o1/v/t16/f2/m69/audible540.mp4'}],
            },
        }
        ig_coexist = deepcopy(ig)
        item(ig_coexist)['variants'] = [v_ig_720_silent, v_ig_unk_720, v_ig_audible, v_ig_audio_only]
        item(ig_coexist)['default'] = {
            'variant_id': 'v-ig-audible-540',
            'source_id': 's-ig-audible-540',
            'url': v_ig_audible['delivery']['sources'][0]['url'],
        }
        contract.validate(ig_coexist)
        ig_coexist_wrong = deepcopy(ig_coexist)
        item(ig_coexist_wrong)['default'] = {
            'variant_id': 'v-ig-unk-720',
            'source_id': 's-c91288981d13aec803576095',
            'url': v_ig_unk_720['delivery']['sources'][0]['url'],
        }
        with self.assertRaisesRegex(ValueError, 'default does not identify an eligible complete file'):
            contract.validate(ig_coexist_wrong)

    def test_attachment_track_kind_contract(self):
        def make_subtitle_attachment(track_kind=None):
            att = {
                'id': 'sub-en-manual',
                'role': 'subtitle',
                'title': 'English',
                'language': 'en',
                'resource': {
                    'id': 'res-sub-en-manual',
                    'role': 'subtitle',
                    'metadata': {
                        'container': 'vtt',
                        'extension': 'vtt',
                        'mime_type': 'text/vtt',
                        'evidence': 'upstream',
                    },
                    'delivery': {
                        'kind': 'file',
                        'sources': [
                            {
                                'id': 's-sub-en',
                                'url': 'https://www.youtube.com/api/timedtext?v=dQw4w9WgXcQ&lang=en&fmt=vtt',
                                'access': 'direct',
                            }
                        ],
                    },
                },
            }
            if track_kind is not None:
                att['track_kind'] = track_kind
            return att

        # Positive: subtitle attachment accepts manual, auto, or omitted track_kind.
        for kind in ('manual', 'auto', None):
            with self.subTest(valid_track_kind=kind):
                r = example(2)
                r['data']['attachments'] = [make_subtitle_attachment(kind)]
                contract.validate(r)

        # Positive: background_audio without track_kind remains valid.
        bgm_ok = example(10)
        contract.validate(bgm_ok)

        # Negative: background_audio MUST NOT carry track_kind.
        for kind in ('manual', 'auto'):
            with self.subTest(bgm_track_kind=kind):
                bgm_bad = example(10)
                bgm_bad['data']['attachments'][0]['track_kind'] = kind
                with self.assertRaisesRegex(ValueError, 'track_kind is only allowed on subtitle attachments'):
                    contract.validate(bgm_bad)

        # Negative: unknown enum / non-string track_kind values on subtitle are rejected.
        for bad_kind in ('translated', 'asr', '', None, 123, True):
            with self.subTest(bad_track_kind=bad_kind):
                r = example(2)
                att = make_subtitle_attachment()
                att['track_kind'] = bad_kind
                r['data']['attachments'] = [att]
                with self.assertRaises(ValueError):
                    contract.validate(r)

    def test_attachment_track_kind_enum_parity_across_four_layers(self):
        expected = {'manual', 'auto'}

        # 1. JSON Schema
        schema_doc = json.loads(
            (ROOT / 'docs/schema/unified-v1/unified-v1.schema.json').read_text(encoding='utf-8')
        )
        schema_enum = set(schema_doc['$defs']['Attachment']['properties']['track_kind']['enum'])
        self.assertEqual(schema_enum, expected)

        # 2. Python contract validator (AST extraction of `attachment['track_kind'] in {...}`)
        py_tree = ast.parse((ROOT / 'scripts/validate-unified-schema.py').read_text(encoding='utf-8'))
        py_enums = set()
        for node in ast.walk(py_tree):
            if (
                isinstance(node, ast.Compare)
                and len(node.ops) == 1
                and isinstance(node.ops[0], ast.In)
                and isinstance(node.left, ast.Subscript)
                and isinstance(node.left.value, ast.Name)
                and node.left.value.id == 'attachment'
                and isinstance(node.left.slice, ast.Constant)
                and node.left.slice.value == 'track_kind'
                and isinstance(node.comparators[0], (ast.Set, ast.Tuple, ast.List))
            ):
                for elt in node.comparators[0].elts:
                    if isinstance(elt, ast.Constant) and isinstance(elt.value, str):
                        py_enums.add(elt.value)
        self.assertEqual(py_enums, expected)

        # 3. Go backend validator (`backend/internal/unified/validate.go`)
        go_src = (ROOT / 'backend/internal/unified/validate.go').read_text(encoding='utf-8')
        go_match = re.search(
            r'attachment\["track_kind"\](.*?)invalid attachment track_kind',
            go_src,
            re.DOTALL,
        )
        self.assertIsNotNone(go_match, 'Could not locate track_kind check in validate.go')
        go_enums = set(re.findall(r'trackKind\s*!=\s*"([^"]+)"', go_match.group(1)))
        self.assertEqual(go_enums, expected)

        # 4. Frontend media contract (`frontend/src/utils/mediaContract.ts`)
        ts_src = (ROOT / 'frontend/src/utils/mediaContract.ts').read_text(encoding='utf-8')
        ts_match = re.search(
            r'function\s+isSubtitleTrackKind\b[^{]*\{([^}]*)\}',
            ts_src,
            re.DOTALL,
        )
        self.assertIsNotNone(ts_match, 'Could not locate isSubtitleTrackKind in mediaContract.ts')
        ts_enums = set(re.findall(r'===\s*"([^"]+)"', ts_match.group(1)))
        self.assertEqual(ts_enums, expected)

        self.assertEqual(schema_enum, py_enums)
        self.assertEqual(py_enums, go_enums)
        self.assertEqual(go_enums, ts_enums)

    def test_golden_fixtures_and_golden_tasks_conform_to_unified_v1(self):
        golden_fixtures_dir = ROOT / 'tests' / 'golden-fixtures'
        validated_fixtures = 0
        for path in sorted(golden_fixtures_dir.rglob('*.json')):
            doc = json.loads(path.read_text(encoding='utf-8'))
            for key in ('media', 'video_media', 'album_media'):
                if key in doc:
                    contract.validate({'schema_version': '1.0', 'code': 'OK', 'data': doc[key]})
                    validated_fixtures += 1
        self.assertGreaterEqual(validated_fixtures, 8)

        golden_tasks_path = ROOT / 'tests' / 'golden-tasks' / 'contract.json'
        golden_tasks = json.loads(golden_tasks_path.read_text(encoding='utf-8'))
        tasks = golden_tasks.get('tasks') or []
        self.assertGreaterEqual(len(tasks), 6)
        for task in tasks:
            contract.validate(task['envelope'])


if __name__ == '__main__':
    unittest.main(verbosity=2)
