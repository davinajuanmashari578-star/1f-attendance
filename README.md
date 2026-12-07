# 1C Informatics Management Attendance System V4 — QR Dinamis + Device Binding

Versi ini dikembangkan langsung dari source V3 yang diberikan. Fitur V3 tetap dipertahankan, dengan tambahan pembatasan satu akun peserta untuk satu identitas browser.

## Fitur V4
- Semua fitur V4: login peserta, scan QR melalui kamera website, QR dinamis, jadwal, status Hadir/Terlambat otomatis, dashboard admin, rekap, ubah status, ekspor CSV.
- Saat login pertama, browser terikat ke akun peserta.
- Satu akun hanya dapat terikat ke satu browser.
- Satu browser hanya dapat terikat ke satu akun.
- Logout tidak menghapus ikatan.
- Admin dapat melihat status ikatan perangkat dan melakukan Reset Perangkat.
- Reset tidak menghapus riwayat absensi.

## File
- `index.html`, `style.css`, `config.js`, `app.js`
- `supabase-schema-v4.sql`
- `README.md`

## 1. Penting sebelum pemasangan
1. Backup database Supabase terlebih dahulu.
2. Simpan salinan website V3 yang sedang digunakan.
3. V4 mengubah signature RPC `submit_attendance_qr` dengan menambahkan parameter `p_device_key`.
4. Gunakan SQL V4 dan source V4 secara bersamaan. Jangan memasang frontend V4 tanpa menjalankan SQL V4.

## 2. Database Supabase
1. Buka Supabase project yang digunakan V3.
2. Buka SQL Editor.
3. Jalankan seluruh isi `supabase-schema-v4.sql`.
4. Pastikan eksekusi berhasil tanpa error.

SQL V4 membuat tabel `participant_devices`, fungsi login yang mengikat browser, pemeriksaan perangkat pada saat absensi, serta fungsi admin untuk melihat dan mereset ikatan. SQL juga mengganti fungsi `submit_attendance_qr` versi V3 dengan versi yang menerima `p_device_key`.

Tabel peserta, kegiatan, admin, QR, dan riwayat absensi tetap menggunakan struktur V3. Karena SQL ini mencakup schema V3 dan perubahan V4, gunakan hanya setelah backup.

## 3. Konfigurasi website
1. Ekstrak ZIP.
2. Buka folder `1c-attendance-v4` di VS Code.
3. Isi `config.js` dengan Supabase Project URL dan publishable/anon key.
4. Jangan pernah menggunakan `service_role` atau secret key pada frontend.
5. Jalankan dengan Live Server untuk uji lokal, atau deploy ke GitHub Pages (HTTPS).

## 4. Alur pengikatan perangkat
1. Peserta membuka website pada browser HP.
2. Saat login pertama, browser membuat ID acak dan menyimpannya di localStorage.
3. Supabase mengikat ID tersebut ke akun peserta.
4. Peserta dapat logout dan login kembali pada browser yang sama.
5. Akun lain yang dicoba dari browser yang sama akan ditolak.
6. Akun peserta yang dicoba dari browser/perangkat berbeda juga akan ditolak sampai admin melakukan reset.

## 5. Reset perangkat oleh admin
1. Login sebagai admin.
2. Buka bagian **Daftar peserta**.
3. Lihat kolom **Perangkat**.
4. Klik **Reset Perangkat** pada peserta yang memang perlu pindah perangkat.
5. Peserta login dari browser baru. Browser baru tersebut akan menjadi perangkat terikat.

Reset hanya melepas ikatan perangkat, tidak menghapus akun peserta atau riwayat absensi.

## 6. Pengujian wajib
- Akun A login pertama kali pada browser HP 1: berhasil, status perangkat Terikat.
- Logout lalu akun A login kembali pada browser HP 1: berhasil.
- Akun B login pada browser HP 1: ditolak.
- Akun A login pada browser HP 2: ditolak.
- Admin reset perangkat akun A.
- Akun A login pada browser HP 2: berhasil dan terikat ke HP 2.
- Akun B tetap tidak bisa memakai browser HP 2.
- Scan QR dari browser yang tidak terikat harus ditolak oleh Supabase.
- Reset perangkat tidak menghapus absensi lama.

## 7. Batasan teknis yang perlu diketahui
Ini adalah pembatasan berdasarkan identitas browser, bukan identitas perangkat keras. Website tidak dapat membaca IMEI dan tidak bisa membuktikan secara mutlak bahwa dua browser berada pada HP fisik yang sama.

Jika pengguna menghapus data situs/localStorage, memakai mode privat, mengganti browser, atau berpindah profil browser, ID baru dapat terbentuk dan admin perlu melakukan reset. Pengguna yang sengaja memanipulasi browser masih mungkin mengakali mekanisme web ini. Untuk kontrol perangkat keras yang lebih kuat dibutuhkan aplikasi native dan mekanisme attestation yang sesuai.

## 8. Catatan keamanan
- Jangan bagikan kode peserta.
- Batasi akun admin dan gunakan password kuat.
- Jangan menaruh service role key pada `config.js`.
- QR dinamis mengurangi penggunaan screenshot QR lama, tetapi tidak menjamin peserta hadir secara fisik di lokasi.
- Sistem ini tidak menggunakan GPS.
- Uji seluruh alur sebelum dipakai pada kegiatan sebenarnya.

## Library eksternal
- Supabase JS v2
- QRCode.js
- html5-qrcode
