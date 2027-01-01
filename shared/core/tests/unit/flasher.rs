use super::*;
use std::collections::VecDeque;

fn make_valid_image(reset_handler: u32) -> Vec<u8> {
    let mut image = vec![0u8; IMAGE_SIZE];
    image[4..8].copy_from_slice(&reset_handler.to_le_bytes());
    image[0x400..0x404].copy_from_slice(&0x7473_15A2u32.to_le_bytes());
    image[0x408..0x40C].copy_from_slice(&0x100u32.to_le_bytes());
    image[0x4FC..0x500].copy_from_slice(&0x4786_CD88u32.to_le_bytes());
    image
}

#[test]
fn sha256_matches_nist_vectors() {
    assert_eq!(
        sha256_hex(b""),
        "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
    );
    assert_eq!(
        sha256_hex(b"abc"),
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    );
}

#[test]
fn validate_image_accepts_a_and_b_and_rejects_bad_inputs() {
    let mut img_a = make_valid_image(0x6004_1235);
    let stamp = b"@STADIA-BUILD@0.1.0+1a2b3c4.20261223T1200Z\0";
    img_a[0x600..0x600 + stamp.len()].copy_from_slice(stamp);
    let parsed = validate_image(&img_a, "fw.bin".into()).expect("valid A image");
    assert_eq!(parsed.partition, "Application A");
    assert_eq!(parsed.offset, 0x6004_0000);
    assert_eq!(parsed.slot, 1);
    assert!(!parsed.official);
    assert_eq!(parsed.build.as_ref().unwrap().version, "0.1.0");

    let img_b = make_valid_image(0x6084_5679);
    let parsed_b = validate_image(&img_b, "b.bin".into()).expect("valid B image");
    assert_eq!(parsed_b.partition, "Application B");
    assert_eq!(parsed_b.slot, 2);

    assert!(validate_image(&[0u8; 100], "short.bin".into()).is_err());

    let mut bootable = make_valid_image(0x6004_1235);
    bootable[0..4].copy_from_slice(&0xD100_2041u32.to_be_bytes());
    assert!(validate_image(&bootable, "boot.bin".into()).is_err());

    let mut bad_info = make_valid_image(0x6004_1235);
    bad_info[0x400] = 0;
    assert!(validate_image(&bad_info, "bad.bin".into()).is_err());

    let bad_reset = make_valid_image(0x2000_0000);
    assert!(validate_image(&bad_reset, "badreset.bin".into()).is_err());
}

#[test]
fn image_target_reset_handler_boundaries() {
    let end_a = 0x6004_0000 + IMAGE_SIZE as u32;
    let end_b = 0x6084_0000 + IMAGE_SIZE as u32;
    for (reset_handler, partition, offset, slot) in [
        (0x6004_0001, "Application A", 0x6004_0000, 1),
        (end_a - 1, "Application A", 0x6004_0000, 1),
        (0x6084_0001, "Application B", 0x6084_0000, 2),
        (end_b - 1, "Application B", 0x6084_0000, 2),
    ] {
        let image = make_valid_image(reset_handler);
        assert_eq!(
            image_target(&image),
            Ok(ImageTarget {
                partition,
                offset,
                slot
            }),
            "reset handler {reset_handler:#x}"
        );
        assert_eq!(
            validate_image(&image, "fw.bin".into()).unwrap().offset,
            offset
        );
    }
    for reset_handler in [
        0x6004_0000, // partition start but not Thumb
        0x6004_1234, // inside the image but not Thumb
        0x6003_FFFF, // below Application A
        end_a + 1,   // exclusive image end
        0x6020_0001, // gap between the image and the partition end
        0x6080_0001, // old inclusive partition bound
        0x6084_0000, // Application B start but not Thumb
        end_b + 1,   // exclusive image end
        0x6100_0001, // old inclusive partition bound
    ] {
        let image = make_valid_image(reset_handler);
        assert_eq!(
            image_target(&image),
            Err(ImageError::BadResetHandler(reset_handler)),
            "reset handler {reset_handler:#x}"
        );
        assert!(validate_image(&image, "fw.bin".into()).is_err());
    }
}

struct FakeTransport {
    sent: Vec<Vec<u8>>,
    replies: VecDeque<Vec<u8>>,
}

impl FakeTransport {
    fn reply_generic(&mut self, status: u32, tag: u8) {
        let mut r = vec![3, 0, 12, 0, 0xA0, 0, 0, 2];
        r.extend_from_slice(&status.to_le_bytes());
        r.extend_from_slice(&(tag as u32).to_le_bytes());
        self.replies.push_back(r);
    }

    fn reply_data(&mut self, data: &[u8]) {
        let mut r = vec![3, 0, 12, 0, 0xA3, 1, 0, 2];
        r.extend_from_slice(&0u32.to_le_bytes());
        r.extend_from_slice(&(data.len() as u32).to_le_bytes());
        self.replies.push_back(r);
        for chunk in data.chunks(512) {
            let mut d = vec![4, 0, (chunk.len() & 0xFF) as u8, (chunk.len() >> 8) as u8];
            d.extend_from_slice(chunk);
            self.replies.push_back(d);
        }
        self.reply_generic(0, 0x03);
    }

    fn reply_read(&mut self, word: u32) {
        let mut r = vec![3, 0, 12, 0, 0xA3, 1, 0, 2];
        r.extend_from_slice(&0u32.to_le_bytes());
        r.extend_from_slice(&4u32.to_le_bytes());
        self.replies.push_back(r);
        let mut d = vec![4, 0, 4, 0];
        d.extend_from_slice(&word.to_le_bytes());
        self.replies.push_back(d);
        self.reply_generic(0, 0x03);
    }
}

impl Transport for FakeTransport {
    fn write(&mut self, report: &[u8]) -> Result<(), String> {
        self.sent.push(report.to_vec());
        Ok(())
    }

    fn read(&mut self, _timeout: Duration) -> Result<Option<Vec<u8>>, String> {
        Ok(self.replies.pop_front())
    }
}

#[test]
fn load_flashloader_sends_sdp_write_and_jump() {
    let mut t = FakeTransport {
        sent: Vec::new(),
        replies: VecDeque::from([
            vec![3, 0x12, 0x34, 0x56, 0x78],
            vec![4, 0x88, 0x88, 0x88, 0x88],
        ]),
    };
    load_flashloader(&mut t, &vec![0xAB; 1200]).expect("load succeeds");
    assert_eq!(t.sent.len(), 4);
    assert_eq!(&t.sent[0][0..3], &[1, 0x04, 0x04]);
    assert_eq!(t.sent[1].len(), 1025);
    assert_eq!(t.sent[2].len(), 1025);
    assert_eq!(&t.sent[3][0..3], &[1, 0x0B, 0x0B]);
}

fn queue_flash_prefix(t: &mut FakeTransport) {
    t.reply_read(0x6C_0001);
    t.reply_generic(0, 0x04);
    t.reply_generic(0, 0x04);
    t.reply_generic(0, 0x11);
    t.reply_read(0);
    t.reply_generic(0, 0x05);
    t.reply_read(0);
    t.reply_generic(0, 0x05);
    for _ in 0..5 {
        t.reply_generic(0, 0x05);
    }
    t.reply_read(0x17EF);
    t.reply_generic(0, 0x04);
    t.reply_generic(0, 0x04);
    t.reply_generic(0, 0x11);
    for _ in 0..3 {
        t.reply_generic(0, 0x05);
    }
}

#[test]
fn flashloader_handles_w25q128jw_flash_sequence() {
    let mut t = FakeTransport {
        sent: Vec::new(),
        replies: VecDeque::new(),
    };
    queue_flash_prefix(&mut t);
    let mut valid = make_valid_image(0x6004_1235);
    for (i, b) in valid.iter_mut().enumerate().skip(0x500) {
        *b = (i % 251) as u8;
    }
    for _ in 0..IMAGE_SIZE.div_ceil(0x4000) {
        t.reply_generic(0, 0x02);
    }
    t.reply_generic(0, 0x04);
    t.reply_generic(0, 0x04);
    for chunk in valid.chunks(0x4000) {
        t.reply_data(chunk);
    }
    t.reply_generic(0, 0x05);
    t.reply_generic(0, 0x0B);

    let fcb_vendor = [0u8; FCB_VENDOR_ID_SIZE];
    let fcb_w25q = [0u8; FCB_W25Q128JW_SIZE];
    let mut events = Vec::new();
    Flashloader::new(&mut t)
        .flash(&valid, &fcb_vendor, &fcb_w25q, &mut |p| events.push(p))
        .expect("flash succeeds");
    assert!(events.contains(&Progress::Verifying(IMAGE_SIZE as u32, IMAGE_SIZE as u32)));
    assert_eq!(events.last(), Some(&Progress::Restarting));
}

#[test]
fn flashloader_readback_mismatch_stops_before_slot_and_reset() {
    let mut t = FakeTransport {
        sent: Vec::new(),
        replies: VecDeque::new(),
    };
    queue_flash_prefix(&mut t);
    let valid = make_valid_image(0x6004_1235);
    for _ in 0..IMAGE_SIZE.div_ceil(0x4000) {
        t.reply_generic(0, 0x02);
    }
    t.reply_generic(0, 0x04);
    t.reply_generic(0, 0x04);
    let mut bad = valid[..0x4000].to_vec();
    bad[0x2000] ^= 0xFF;
    t.reply_data(&bad);

    let fcb_vendor = [0u8; FCB_VENDOR_ID_SIZE];
    let fcb_w25q = [0u8; FCB_W25Q128JW_SIZE];
    let err = Flashloader::new(&mut t)
        .flash(&valid, &fcb_vendor, &fcb_w25q, &mut |_| {})
        .expect_err("mismatch must fail");
    assert!(err.contains("readback"), "{err}");
    assert!(t.replies.is_empty());
}

#[test]
fn flashloader_rejects_short_and_bootable_images_without_io() {
    let fcb_vendor = [0u8; FCB_VENDOR_ID_SIZE];
    let fcb_w25q = [0u8; FCB_W25Q128JW_SIZE];
    for image in [
        vec![0u8; 0x600],
        {
            let mut bootable = make_valid_image(0x6004_1235);
            bootable[0..4].copy_from_slice(&0xD100_2041u32.to_be_bytes());
            bootable
        },
        make_valid_image(0x6004_1234),
        make_valid_image(0x6004_0000 + IMAGE_SIZE as u32 + 1),
    ] {
        let mut t = FakeTransport {
            sent: Vec::new(),
            replies: VecDeque::new(),
        };
        assert!(Flashloader::new(&mut t)
            .flash(&image, &fcb_vendor, &fcb_w25q, &mut |_| {})
            .is_err());
        assert!(t.sent.is_empty());
    }
}

#[test]
fn flashloader_files_validate_by_name_slot_and_size() {
    let mut files = FlashloaderFiles::default();
    assert!(!files.is_complete());
    assert_eq!(files.loaded_flags(), [false, false, false]);
    assert!(files.as_refs().is_none());

    assert!(files.accept("unknown.bin", vec![0u8; 512], None).is_err());
    assert!(files
        .accept(FLASHLOADER_IMAGE_NAME, vec![0u8; 100], None)
        .is_err());

    assert_eq!(
        files
            .accept(
                FLASHLOADER_IMAGE_NAME,
                vec![1u8; FLASHLOADER_IMAGE_SIZE],
                None
            )
            .unwrap(),
        FlashloaderSlot::Flashloader
    );
    assert_eq!(
        files
            .accept(
                "vendor_custom.bin",
                vec![2u8; FCB_VENDOR_ID_SIZE],
                Some(FlashloaderSlot::FcbVendorId)
            )
            .unwrap(),
        FlashloaderSlot::FcbVendorId
    );
    assert_eq!(
        files
            .accept(FCB_W25Q128JW_NAME, vec![3u8; FCB_W25Q128JW_SIZE], None)
            .unwrap(),
        FlashloaderSlot::FcbW25q128jw
    );
    assert!(files.is_complete());
    assert_eq!(files.loaded_flags(), [true, true, true]);
    assert!(files.as_refs().is_some());
}
