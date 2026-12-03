-- Live board and Champions podium background (Admin > Sponsors & organizers): 'video' = the looping champions-loop.webm,
-- 'image' = the uploaded background picture. Null = the picture when one is uploaded, else the video.
alter table events add column if not exists backdrop text;
