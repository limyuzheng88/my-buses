import http from 'node:http';
const inMin = (m) => new Date(Date.now() + m * 60000).toISOString();
http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (req.headers.accountkey !== 'testkey') { res.writeHead(401); return res.end('{}'); }
  res.setHeader('content-type', 'application/json');
  if (u.pathname.endsWith('/BusArrivalv2')) {
    return res.end(JSON.stringify({ BusStopCode: u.searchParams.get('BusStopCode'), Services: [
      { ServiceNo: '74', Operator: 'SBST',
        NextBus:  { EstimatedArrival: inMin(4.5), Load: 'SEA', Feature: 'WAB', Type: 'DD' },
        NextBus2: { EstimatedArrival: inMin(14), Load: 'SDA', Feature: '', Type: 'SD' },
        NextBus3: { EstimatedArrival: '', Load: '', Feature: '', Type: '' } },
      { ServiceNo: '9', Operator: 'SBST',
        NextBus:  { EstimatedArrival: '', Load: '', Feature: '', Type: '' },
        NextBus2: { EstimatedArrival: '', Load: '', Feature: '', Type: '' },
        NextBus3: { EstimatedArrival: '', Load: '', Feature: '', Type: '' } } ] }));
  }
  if (u.pathname.endsWith('/BusRoutes')) {   // bus 74 both ways between the two test stops (split across two pages), bus 9 one way
    const skip = Number(u.searchParams.get('$skip') || 0);
    const r = (ServiceNo, Direction, StopSequence, BusStopCode) => ({ ServiceNo, Operator: 'SBST', Direction, StopSequence, BusStopCode, Distance: 0 });
    const filler = Array.from({ length: 497 }, (_, i) => r('999', 1, i + 1, i % 2 ? '83139' : '01012'));   // a full first page of 500
    const value = skip === 0 ? [r('74', 1, 2, '01012'), r('74', 1, 1, '83139'), r('74', 2, 2, '83139'), ...filler]
      : skip === 500 ? [r('74', 2, 1, '01012'), r('9', 1, 1, '01012'), r('9', 1, 2, '83139')] : [];
    return res.end(JSON.stringify({ value }));
  }
  if (u.pathname.endsWith('/BusStops')) {
    const skip = Number(u.searchParams.get('$skip') || 0);
    const value = skip === 0 ? [{ BusStopCode: '01012', RoadName: 'Test Rd', Description: 'Opp Test Blk', Latitude: 1.3, Longitude: 103.8 }] : [];
    return res.end(JSON.stringify({ value }));
  }
  res.writeHead(404); res.end('{}');
}).listen(3222);
